/**
 * The name a signed-in player shows: their .kas / .k name, else their Kasseal profile name, else a short address.
 * Read-only from Kasseal's public API (`GET /v1/profiles/{address}`: `profile.kaspaName.name` is present only while
 * the address chose it and still owns it, `profile.name` is moderated by Kasseal). Cached 10 minutes; a failed
 * lookup keeps the short address and is retried after a minute. The game never waits for it.
 */
import { shortAddress } from '@kasseal/seal-race-net';

export interface ShownName {
  name: string;
  kaspaName: string | null;
}

const TTL_MS = 10 * 60_000;
const RETRY_MS = 60_000;
const TIMEOUT_MS = 5_000;
/** Longest name drawn on a tag; longer ones are cut with an ellipsis. */
export const TAG_NAME_MAX = 24;

const clip = (s: string): string => (s.length > TAG_NAME_MAX ? `${s.slice(0, TAG_NAME_MAX - 1)}…` : s);
/** Strip control characters and collapse spaces (the API already moderates; this is only for drawing). */
const clean = (s: string): string => s.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();

export class NameLookup {
  readonly #api: string;
  readonly #fetch: typeof fetch;
  readonly #clock: () => number;
  readonly #cache = new Map<string, { v: ShownName; until: number }>();
  readonly #pending = new Map<string, Promise<ShownName>>();

  constructor(api: string, f: typeof fetch = fetch, clock: () => number = Date.now) {
    this.#api = api;
    this.#fetch = f;
    this.#clock = clock;
  }

  /** What to show right now (cached, or the short address). */
  now(address: string): ShownName {
    return this.#cache.get(address)?.v ?? { name: shortAddress(address), kaspaName: null };
  }

  /** Look it up (or the cached value while fresh). Never throws. */
  resolve(address: string): Promise<ShownName> {
    const c = this.#cache.get(address);
    if (c && c.until > this.#clock()) return Promise.resolve(c.v);
    const p = this.#pending.get(address);
    if (p) return p;
    const run = this.#fetchName(address).then((v) => {
      this.#cache.set(address, { v: v ?? this.now(address), until: this.#clock() + (v ? TTL_MS : RETRY_MS) });
      return v ?? this.now(address);
    }).finally(() => this.#pending.delete(address));
    this.#pending.set(address, run);
    return run;
  }

  async #fetchName(address: string): Promise<ShownName | null> {
    if (this.#api === '') return { name: shortAddress(address), kaspaName: null };
    try {
      const r = await this.#fetch(`${this.#api}/v1/profiles/${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
      if (r.status === 404) return { name: shortAddress(address), kaspaName: null };
      if (!r.ok) return null;
      const j = (await r.json()) as { profile?: { name?: unknown; kaspaName?: { name?: unknown } } | null };
      const kas = typeof j.profile?.kaspaName?.name === 'string' ? clean(j.profile.kaspaName.name) : '';
      const prof = typeof j.profile?.name === 'string' ? clean(j.profile.name) : '';
      if (kas !== '') return { name: clip(kas), kaspaName: kas };
      if (prof !== '') return { name: clip(prof), kaspaName: null };
      return { name: shortAddress(address), kaspaName: null };
    } catch {
      return null;
    }
  }
}
