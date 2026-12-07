/**
 * The game's Kaspa totals for the Leaderboard trackers (`GET /play/stats/kaspa`), kept in the identity SQLite file.
 *
 *   shop_donations  one row per confirmed Shop covenant purchase (txid unique): the amount its output 2 paid to the
 *                   network's fund address. Written by `ShopChain.claim` after every check passed.
 *   purchases       (the store's table, read only here) one row per plain-payment Shop purchase, written by
 *                   `Identity.claim` only once the payment was CONFIRM_DEPTH deep from the buyer's own address; `sompi`
 *                   is what its outputs paid to the shop address (SEAL_RACE_SHOP_ADDRESS, the fund address). The table
 *                   holds every purchase since the shop opened, so this side is exact from the start.
 * The donation total is both, by txid (a txid counted once). Any other money arriving at the fund address (on testnet
 * a personal test wallet) is never read.
 *   kaspa_totals    one row: the network fees of the transactions the relay saw land (records, chat lines, emotes,
 *                   withdraws, keyless refunds) and their count, since `since` (the first start with this table).
 *
 * Landings are added in memory and written once a second by the chain timer (`flush`), so a busy race costs one
 * UPDATE a second, not one per record. Reads are cached (`cacheMs`).
 */
import type { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS purchases (
  txid TEXT PRIMARY KEY, address TEXT NOT NULL, item_id TEXT NOT NULL, sompi TEXT NOT NULL, at INTEGER NOT NULL,
  UNIQUE (address, item_id)
);
CREATE TABLE IF NOT EXISTS shop_donations (
  txid TEXT PRIMARY KEY, address TEXT NOT NULL, fund_sompi TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kaspa_totals (
  id INTEGER PRIMARY KEY CHECK (id = 1), miners_sompi TEXT NOT NULL, tx_count INTEGER NOT NULL, since INTEGER NOT NULL
);
`;

export interface KaspaTotalsSnapshot {
  donatedSompi: bigint;
  purchases: number;
  minersSompi: bigint;
  txCount: number;
  since: number;
}

export class KaspaTotals {
  readonly #db: DatabaseSync;
  readonly #clock: () => number;
  readonly #cacheMs: number;
  #pendingFee = 0n;
  #pendingCount = 0;
  #cache: { at: number; snap: KaspaTotalsSnapshot } | null = null;

  constructor(db: DatabaseSync, clock: () => number = Date.now, cacheMs = 15_000) {
    this.#db = db;
    this.#clock = clock;
    this.#cacheMs = cacheMs;
    db.exec(SCHEMA);
    db.prepare(`INSERT OR IGNORE INTO kaspa_totals (id, miners_sompi, tx_count, since) VALUES (1, '0', 0, ?)`).run(clock());
  }

  /** A relayed transaction landed with this fee (sompi). */
  landed(feeSompi: bigint): void {
    if (feeSompi <= 0n) return;
    this.#pendingFee += feeSompi;
    this.#pendingCount++;
  }

  /** A confirmed Shop purchase paid `fundSompi` to the fund address (once per txid). */
  donation(txid: string, address: string, fundSompi: bigint): void {
    this.#db.prepare('INSERT OR IGNORE INTO shop_donations (txid, address, fund_sompi, at) VALUES (?, ?, ?, ?)').run(txid, address, fundSompi.toString(), this.#clock());
  }

  /** Write the landings added since the last flush. */
  flush(): void {
    if (this.#pendingCount === 0) return;
    const r = this.#db.prepare('SELECT miners_sompi FROM kaspa_totals WHERE id = 1').get() as Record<string, unknown>;
    const total = BigInt(String(r['miners_sompi'])) + this.#pendingFee;
    this.#db.prepare('UPDATE kaspa_totals SET miners_sompi = ?, tx_count = tx_count + ? WHERE id = 1').run(total.toString(), this.#pendingCount);
    this.#pendingFee = 0n;
    this.#pendingCount = 0;
  }

  /** The totals now (landings not yet flushed included), cached `cacheMs`. */
  snapshot(): KaspaTotalsSnapshot {
    const now = this.#clock();
    if (this.#cache && now - this.#cache.at < this.#cacheMs) return this.#cache.snap;
    const m = this.#db.prepare('SELECT miners_sompi, tx_count, since FROM kaspa_totals WHERE id = 1').get() as Record<string, unknown>;
    let donated = 0n;
    let purchases = 0;
    const rows = this.#db.prepare(`SELECT fund_sompi AS s FROM shop_donations
      UNION ALL SELECT sompi AS s FROM purchases WHERE txid NOT IN (SELECT txid FROM shop_donations)`).iterate() as Iterable<Record<string, unknown>>;
    for (const r of rows) {
      donated += BigInt(String(r['s']));
      purchases++;
    }
    const snap: KaspaTotalsSnapshot = {
      donatedSompi: donated, purchases,
      minersSompi: BigInt(String(m['miners_sompi'])) + this.#pendingFee, txCount: Number(m['tx_count']) + this.#pendingCount, since: Number(m['since']),
    };
    this.#cache = { at: now, snap };
    return snap;
  }
}
