/**
 * The identity data: one SQLite file (`<SEAL_RACE_DATA_DIR>/seal-race.db`) in the game container's volume, through
 * Node's built-in `node:sqlite` (no new package, no database server to run). One process writes it (the game server
 * is a single process), WAL mode, synchronous NORMAL. Back it up by copying the file (`sqlite3 .backup`, or a copy
 * while the server is stopped). Without a data dir it lives in memory (tests and local runs).
 *
 * Tables:
 *   monthly    one row per (season 'YYYY-MM', address): the leaderboard and the badge counts
 *   players    first sight of an address, and the Sponsor hook: sponsored_at (null = never sponsored)
 *   purchases  one row per shop payment: txid unique (one txid = one purchase), (address, item) unique
 *   pending_claims  a shop payment claimed but not settled yet (not seen, not deep enough, or the Kaspa API down): the
 *              server keeps checking it until it is owned or refused, and `first_at` keeps its age from the first claim;
 *              `seen_at` when the Kaspa API first knew the txid (null: never), `checked_at` its last answer about it
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EMPTY_STATS } from '@kasseal/seal-race-net';
import type { LeaderboardBy, PlayerStats } from '@kasseal/seal-race-net';

export interface RaceLine {
  address: string;
  season: string;
  finished: boolean;
  /** Counts toward wins and podiums (enough humans in the race). */
  ranked: boolean;
  place: number;
  timeMs: number | null;
  track: string;
  coins: number;
  airCoins: number;
  storm: boolean;
}

export interface Purchase {
  txid: string;
  address: string;
  itemId: string;
  sompi: bigint;
  at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS monthly (
  season TEXT NOT NULL, address TEXT NOT NULL,
  races INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, podiums INTEGER NOT NULL DEFAULT 0,
  coins INTEGER NOT NULL DEFAULT 0, air_coins INTEGER NOT NULL DEFAULT 0, storms INTEGER NOT NULL DEFAULT 0,
  best_glacier_ms INTEGER, best_canyon_ms INTEGER,
  PRIMARY KEY (season, address)
);
CREATE TABLE IF NOT EXISTS players (
  address TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, sponsored_at INTEGER
);
CREATE TABLE IF NOT EXISTS purchases (
  txid TEXT PRIMARY KEY, address TEXT NOT NULL, item_id TEXT NOT NULL, sompi TEXT NOT NULL, at INTEGER NOT NULL,
  UNIQUE (address, item_id)
);
CREATE TABLE IF NOT EXISTS pending_claims (
  txid TEXT NOT NULL, address TEXT NOT NULL, item_id TEXT NOT NULL, first_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (txid, address)
);
`;

export interface PendingClaim {
  txid: string;
  address: string;
  itemId: string;
  firstAt: number;
  tries: number;
  /** When the Kaspa API first knew the transaction; null while it never did. */
  seenAt: number | null;
  /** The Kaspa API's last answer about it; null before any. */
  checkedAt: number | null;
}

const ORDER: Record<LeaderboardBy, string> = {
  wins: 'wins DESC, podiums DESC, races ASC',
  races: 'races DESC, wins DESC',
  coins: 'coins DESC, races ASC',
  'glacier-run': 'best_glacier_ms ASC',
  'ice-canyon': 'best_canyon_ms ASC',
};
const VALUE: Record<LeaderboardBy, string> = {
  wins: 'wins', races: 'races', coins: 'coins', 'glacier-run': 'best_glacier_ms', 'ice-canyon': 'best_canyon_ms',
};

type Row = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0);
const opt = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));

function statsOf(r: Row | undefined): PlayerStats {
  if (!r) return { ...EMPTY_STATS };
  return {
    races: num(r['races']), wins: num(r['wins']), podiums: num(r['podiums']), coins: num(r['coins']),
    airCoins: num(r['air_coins']), storms: num(r['storms']), bestGlacierMs: opt(r['best_glacier_ms']), bestCanyonMs: opt(r['best_canyon_ms']),
  };
}

export class IdentityStore {
  readonly db: DatabaseSync;

  constructor(dataDir: string) {
    let path = ':memory:';
    if (dataDir !== '') {
      mkdirSync(dataDir, { recursive: true });
      path = join(dataDir, 'seal-race.db');
    }
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 2000;');
    this.db.exec(SCHEMA);
    for (const col of ['seen_at INTEGER', 'checked_at INTEGER']) {
      try {
        this.db.exec(`ALTER TABLE pending_claims ADD COLUMN ${col}`);
      } catch {
        /* already there */
      }
    }
  }

  close(): void {
    this.db.close();
  }

  /** First sight of an address (a sign-in). */
  seen(address: string, now: number): void {
    this.db.prepare('INSERT OR IGNORE INTO players (address, first_seen) VALUES (?, ?)').run(address, now);
  }

  /** Sponsor hook: true while Kasseal has never sponsored a race for this address. */
  sponsorEligible(address: string): boolean {
    const r = this.db.prepare('SELECT sponsored_at FROM players WHERE address = ?').get(address) as Row | undefined;
    return r === undefined || r['sponsored_at'] === null;
  }

  /** Sponsor hook: mark the address as sponsored (false when it already was). */
  markSponsored(address: string, now: number): boolean {
    this.seen(address, now);
    return this.db.prepare('UPDATE players SET sponsored_at = ? WHERE address = ? AND sponsored_at IS NULL').run(now, address).changes === 1;
  }

  /** Add one race to an address's month. */
  record(l: RaceLine): void {
    const best = l.finished && l.timeMs !== null ? l.timeMs : null;
    const col = l.track === 'glacier-run' ? 'best_glacier_ms' : l.track === 'ice-canyon' ? 'best_canyon_ms' : null;
    this.db.prepare(`INSERT INTO monthly (season, address) VALUES (?, ?) ON CONFLICT DO NOTHING`).run(l.season, l.address);
    this.db.prepare(`UPDATE monthly SET
        races = races + ?, wins = wins + ?, podiums = podiums + ?, coins = coins + ?, air_coins = air_coins + ?, storms = storms + ?
      WHERE season = ? AND address = ?`).run(
      l.finished ? 1 : 0, l.ranked && l.finished && l.place === 1 ? 1 : 0, l.ranked && l.finished && l.place <= 3 ? 1 : 0,
      l.coins, l.airCoins, l.storm && l.finished ? 1 : 0, l.season, l.address,
    );
    if (col !== null && best !== null) {
      this.db.prepare(`UPDATE monthly SET ${col} = ? WHERE season = ? AND address = ? AND (${col} IS NULL OR ${col} > ?)`).run(best, l.season, l.address, best);
    }
  }

  /** One month's stats of an address. */
  month(season: string, address: string): PlayerStats {
    return statsOf(this.db.prepare('SELECT * FROM monthly WHERE season = ? AND address = ?').get(season, address) as Row | undefined);
  }

  /** All-time stats of an address (sums; best times are the best of any month). */
  allTime(address: string): PlayerStats {
    const r = this.db.prepare(`SELECT SUM(races) races, SUM(wins) wins, SUM(podiums) podiums, SUM(coins) coins, SUM(air_coins) air_coins,
      SUM(storms) storms, MIN(best_glacier_ms) best_glacier_ms, MIN(best_canyon_ms) best_canyon_ms FROM monthly WHERE address = ?`).get(address) as Row | undefined;
    return r && r['races'] !== null ? statsOf(r) : { ...EMPTY_STATS };
  }

  /** The top `limit` of a season. */
  top(season: string, by: LeaderboardBy, limit: number): { address: string; value: number }[] {
    const v = VALUE[by];
    const rows = this.db.prepare(`SELECT address, ${v} AS v FROM monthly WHERE season = ? AND ${v} IS NOT NULL AND ${v} > 0
      ORDER BY ${ORDER[by]}, address LIMIT ?`).all(season, limit) as Row[];
    return rows.map((r) => ({ address: String(r['address']), value: num(r['v']) }));
  }

  seasons(): string[] {
    return (this.db.prepare('SELECT DISTINCT season FROM monthly ORDER BY season DESC LIMIT 24').all() as Row[]).map((r) => String(r['season']));
  }

  // ------------------------------------------------------------ shop

  owned(address: string): string[] {
    return (this.db.prepare('SELECT item_id FROM purchases WHERE address = ? ORDER BY at').all(address) as Row[]).map((r) => String(r['item_id']));
  }

  purchaseOf(txid: string): Purchase | null {
    const r = this.db.prepare('SELECT * FROM purchases WHERE txid = ?').get(txid) as Row | undefined;
    if (!r) return null;
    return { txid: String(r['txid']), address: String(r['address']), itemId: String(r['item_id']), sompi: BigInt(String(r['sompi'])), at: num(r['at']) };
  }

  /** Keep a claim that is not settled yet (the first claim's time stays); the item is the latest one asked for. */
  addPendingClaim(c: { txid: string; address: string; itemId: string; at: number }): void {
    this.db.prepare(`INSERT INTO pending_claims (txid, address, item_id, first_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (txid, address) DO UPDATE SET item_id = excluded.item_id, tries = tries + 1`).run(c.txid, c.address, c.itemId, c.at);
  }

  pendingClaimOf(txid: string, address: string): PendingClaim | null {
    const r = this.db.prepare('SELECT * FROM pending_claims WHERE txid = ? AND address = ?').get(txid, address) as Row | undefined;
    return r ? pendingOf(r) : null;
  }

  /** An address's unsettled claims (the Shop shows them as confirming), oldest first. */
  pendingClaims(address: string): PendingClaim[] {
    return (this.db.prepare('SELECT * FROM pending_claims WHERE address = ? ORDER BY first_at').all(address) as Row[]).map(pendingOf);
  }

  /** Every unsettled claim, oldest first. */
  allPendingClaims(limit: number): PendingClaim[] {
    return (this.db.prepare('SELECT * FROM pending_claims ORDER BY first_at LIMIT ?').all(limit) as Row[]).map(pendingOf);
  }

  /**
   * The claims the server checks next, fairly: those whose transaction the Kaspa API has seen first (the newest seen
   * first: real payments settle at once), then the never-seen ones round robin over addresses (each address's least
   * recently checked one, then each address's next), so no address's pile of txids holds the others back.
   */
  claimsToRetry(limit: number): PendingClaim[] {
    return (this.db.prepare(`SELECT * FROM (
        SELECT p.*, ROW_NUMBER() OVER (PARTITION BY address, seen_at IS NULL ORDER BY COALESCE(checked_at, 0), first_at) AS rn FROM pending_claims p
      ) ORDER BY (seen_at IS NULL), seen_at DESC, rn, COALESCE(checked_at, 0), first_at LIMIT ?`).all(limit) as Row[]).map(pendingOf);
  }

  /** How many claims are kept; `unseen`: only those the Kaspa API never knew. */
  pendingClaimCount(unseen = false): number {
    return num((this.db.prepare(`SELECT COUNT(*) AS n FROM pending_claims${unseen ? ' WHERE seen_at IS NULL' : ''}`).get() as Row)['n']);
  }

  /** The Kaspa API answered about a kept claim's transaction (`seen`: it knows it). */
  claimChecked(txid: string, address: string, now: number, seen: boolean): void {
    this.db.prepare('UPDATE pending_claims SET checked_at = ?, seen_at = CASE WHEN ? = 1 THEN COALESCE(seen_at, ?) ELSE seen_at END WHERE txid = ? AND address = ?')
      .run(now, seen ? 1 : 0, now, txid, address);
  }

  dropPendingClaim(txid: string, address: string): void {
    this.db.prepare('DELETE FROM pending_claims WHERE txid = ? AND address = ?').run(txid, address);
  }

  /** Record a purchase; false when the txid or (address, item) is already recorded. */
  addPurchase(p: Purchase): boolean {
    try {
      this.db.prepare('INSERT INTO purchases (txid, address, item_id, sompi, at) VALUES (?, ?, ?, ?, ?)').run(p.txid, p.address, p.itemId, p.sompi.toString(), p.at);
      return true;
    } catch {
      return false;
    }
  }
}

function pendingOf(r: Row): PendingClaim {
  return {
    txid: String(r['txid']), address: String(r['address']), itemId: String(r['item_id']), firstAt: num(r['first_at']), tries: num(r['tries']),
    seenAt: opt(r['seen_at']), checkedAt: opt(r['checked_at']),
  };
}
