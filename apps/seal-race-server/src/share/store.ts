/**
 * Share links, in the identity SQLite file (identity/store.ts): one small row per race and racer, and
 * one per shared outfit. The URL holds only the row's random code; every figure on a card is read from here (or live
 * from the shop tables), never from a client. Rows expire after `SHARE_TTL_MS` (90 days) and are pruned on the next
 * write after an hour has passed.
 *
 *   share_races  code, expiry, seat's place / field / time, PB, best combo, outfit, guest name, chain figures
 *   share_fits   code, expiry, address, the outfit at share time (the donation and the item count are read live)
 */
import { randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Outfit } from './cards.ts';

export const SHARE_TTL_MS = 90 * 24 * 3600_000;
const PRUNE_EVERY_MS = 3600_000;
/** 10 characters of 62: about 59 bits, unguessable and short. */
export const CODE_LEN = 10;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const CODE_RE = /^[A-Za-z0-9]{10}$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS share_races (
  code TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  address TEXT, name TEXT, track TEXT NOT NULL, place INTEGER NOT NULL, field INTEGER NOT NULL, time_ms INTEGER,
  pb INTEGER NOT NULL DEFAULT 0, combo INTEGER NOT NULL DEFAULT 0, outfit TEXT NOT NULL,
  moves INTEGER, txs INTEGER, fee_sompi TEXT
);
CREATE INDEX IF NOT EXISTS share_races_expiry ON share_races (expires_at);
CREATE TABLE IF NOT EXISTS share_fits (
  code TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, address TEXT NOT NULL, outfit TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS share_fits_expiry ON share_fits (expires_at);
CREATE INDEX IF NOT EXISTS share_fits_address ON share_fits (address, outfit);
`;

export interface RaceShare {
  code: string;
  createdAt: number;
  /** The signed-in racer (never shown; it reads the live donation and the name), or null for a guest. */
  address: string | null;
  /** A guest's room name (public on the results), null for signed-in racers. */
  name: string | null;
  track: string;
  place: number;
  field: number;
  timeMs: number | null;
  pb: boolean;
  combo: number;
  outfit: Outfit;
  chain: { moves: number; tx: number; feeSompi: bigint } | null;
}

export interface FitShare {
  code: string;
  createdAt: number;
  address: string;
  outfit: Outfit;
}

type Row = Record<string, unknown>;
const n = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0);

export function newCode(): string {
  let s = '';
  for (let i = 0; i < CODE_LEN; i++) s += ALPHABET[randomInt(0, ALPHABET.length)];
  return s;
}

function outfitOf(text: unknown): Outfit {
  try {
    const o = JSON.parse(String(text)) as Record<string, unknown>;
    const s = (k: string): string | undefined => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
    const out: Outfit = { bodyColor: s('bodyColor') ?? 'teal' };
    for (const k of ['head', 'neck', 'face', 'body'] as const) {
      const v = s(k);
      if (v !== undefined && v !== 'none') out[k] = v;
    }
    return out;
  } catch {
    return { bodyColor: 'teal' };
  }
}

/** A stable text of an outfit (the same outfit always gives the same text). */
export const outfitKey = (o: Outfit): string => JSON.stringify({ bodyColor: o.bodyColor, head: o.head ?? 'none', neck: o.neck ?? 'none', face: o.face ?? 'none', body: o.body ?? 'none' });

export class ShareStore {
  readonly #db: DatabaseSync;
  readonly #clock: () => number;
  #prunedAt = -Infinity;

  constructor(db: DatabaseSync, clock: () => number = Date.now) {
    this.#db = db;
    this.#clock = clock;
    db.exec(SCHEMA);
    this.prune();
  }

  /** Drop expired rows (also runs by itself on a write, at most hourly). Returns how many went. */
  prune(): number {
    const now = this.#clock();
    this.#prunedAt = now;
    const a = this.#db.prepare('DELETE FROM share_races WHERE expires_at <= ?').run(now).changes;
    const b = this.#db.prepare('DELETE FROM share_fits WHERE expires_at <= ?').run(now).changes;
    return Number(a) + Number(b);
  }

  #maybePrune(now: number): void {
    if (now - this.#prunedAt >= PRUNE_EVERY_MS) this.prune();
  }

  /** Keep a race result; returns its code. */
  addRace(r: Omit<RaceShare, 'code' | 'createdAt'>): string {
    const now = this.#clock();
    this.#maybePrune(now);
    for (;;) {
      const code = newCode();
      try {
        this.#db.prepare(`INSERT INTO share_races (code, created_at, expires_at, address, name, track, place, field, time_ms, pb, combo, outfit, moves, txs, fee_sompi)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          code, now, now + SHARE_TTL_MS, r.address, r.name, r.track, r.place, r.field, r.timeMs, r.pb ? 1 : 0, r.combo, outfitKey(r.outfit),
          r.chain ? r.chain.moves : null, r.chain ? r.chain.tx : null, r.chain ? r.chain.feeSompi.toString() : null,
        );
        return code;
      } catch (e) {
        if (!/UNIQUE|PRIMARY/i.test((e as Error).message)) throw e; // a code clash (never in practice): draw again
      }
    }
  }

  race(code: string): RaceShare | null {
    if (!CODE_RE.test(code)) return null;
    const r = this.#db.prepare('SELECT * FROM share_races WHERE code = ? AND expires_at > ?').get(code, this.#clock()) as Row | undefined;
    if (!r) return null;
    const moves = r['moves'];
    return {
      code, createdAt: n(r['created_at']), address: r['address'] === null ? null : String(r['address']), name: r['name'] === null ? null : String(r['name']),
      track: String(r['track']), place: n(r['place']), field: n(r['field']), timeMs: r['time_ms'] === null ? null : n(r['time_ms']),
      pb: n(r['pb']) === 1, combo: n(r['combo']), outfit: outfitOf(r['outfit']),
      chain: moves === null || moves === undefined ? null : { moves: n(moves), tx: n(r['txs']), feeSompi: BigInt(String(r['fee_sompi'] ?? '0')) },
    };
  }

  /** The code of an address's outfit: the one it already shared (same outfit, still valid) or a new one. */
  addFit(address: string, outfit: Outfit): string {
    const now = this.#clock();
    this.#maybePrune(now);
    const key = outfitKey(outfit);
    const old = this.#db.prepare('SELECT code FROM share_fits WHERE address = ? AND outfit = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1').get(address, key, now) as Row | undefined;
    if (old) {
      // shared again: the link lives another 90 days
      this.#db.prepare('UPDATE share_fits SET expires_at = ? WHERE code = ?').run(now + SHARE_TTL_MS, String(old['code']));
      return String(old['code']);
    }
    for (;;) {
      const code = newCode();
      try {
        this.#db.prepare('INSERT INTO share_fits (code, created_at, expires_at, address, outfit) VALUES (?, ?, ?, ?, ?)').run(code, now, now + SHARE_TTL_MS, address, key);
        return code;
      } catch (e) {
        if (!/UNIQUE|PRIMARY/i.test((e as Error).message)) throw e;
      }
    }
  }

  /** How many fit links an address made since `since` (a cap against filling the table). */
  fitsSince(address: string, since: number): number {
    const r = this.#db.prepare('SELECT COUNT(*) AS c FROM share_fits WHERE address = ? AND created_at >= ?').get(address, since) as Row | undefined;
    return n(r?.['c']);
  }

  fit(code: string): FitShare | null {
    if (!CODE_RE.test(code)) return null;
    const r = this.#db.prepare('SELECT * FROM share_fits WHERE code = ? AND expires_at > ?').get(code, this.#clock()) as Row | undefined;
    if (!r) return null;
    return { code, createdAt: n(r['created_at']), address: String(r['address']), outfit: outfitOf(r['outfit']) };
  }

  /** Rows kept now (tests and metrics). */
  counts(): { races: number; fits: number } {
    const a = this.#db.prepare('SELECT COUNT(*) AS c FROM share_races').get() as Row;
    const b = this.#db.prepare('SELECT COUNT(*) AS c FROM share_fits').get() as Row;
    return { races: n(a['c']), fits: n(b['c']) };
  }
}
