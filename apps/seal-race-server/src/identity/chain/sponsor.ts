/**
 * The sponsored first race: the first 100 races in total, one per new address, paid
 * from a sponsor wallet the operator funds once (100 tKAS on testnet-10, 25 KAS on mainnet). When it runs out, the offer
 * disappears; nobody tops it up.
 *
 * A sponsored coin is a RaceDeposit whose owner is the sponsor: every way out (withdraw, reclaim, refundExpired) pays
 * the sponsor, so nothing can reach the player. 0.5 KAS, 2 h expiry, one race, up to 10 chat lines.
 *
 * Caps, all in code (no admin): 100 ever, 1 per address (`players.sponsored_at`), 1 per IP per 24 h, 30 per UTC day,
 * 15 coins in flight. Halt: the sponsor remembers every sponsor outpoint it has seen and every one it spent; an
 * outpoint that disappears without our spend (someone else used the key) halts the sponsor for good (a row in SQLite;
 * the operator clears it by hand if needed).
 *
 * The key: a file (path from `SEAL_RACE_SPONSOR_KEY_FILE`) holding the 32-byte secret as 64 hex characters, mounted
 * into the container. The loss is bounded by the wallet's one-time balance. Tests use a throwaway key; nothing here
 * runs against a real node in this repository.
 */
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildDepositFunding, expiryFor, fromHex, p2pkAddress, p2pkScriptOf, signInput, toHex, xOnlyPublicKey,
} from '@kasseal/seal-race-net/chain';
import type { P2pkUtxo } from '@kasseal/seal-race-net/chain';
import type { IdentityStore } from '../store.ts';
import type { SponsorConfig } from './config.ts';
import { DepositError } from './deposits.ts';
import type { Deposit, DepositRegistry } from './deposits.ts';
import type { ChainNode, NodeUtxo } from './node.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sponsor (
  id INTEGER PRIMARY KEY CHECK (id = 1), total INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL DEFAULT '', today INTEGER NOT NULL DEFAULT 0,
  halted INTEGER NOT NULL DEFAULT 0, halt_reason TEXT
);
INSERT OR IGNORE INTO sponsor (id) VALUES (1);
CREATE TABLE IF NOT EXISTS sponsor_ips (ip TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sponsor_outpoints (outpoint TEXT PRIMARY KEY, spent_by_us INTEGER NOT NULL DEFAULT 0);
`;

export type SponsorRefusal = 'off' | 'halted' | 'used-up' | 'daily' | 'busy' | 'address' | 'ip' | 'funds';

/** Read a sponsor key file (64 hex characters, whitespace ignored). */
export function readSponsorKey(path: string, read: (p: string) => string = (p) => readFileSync(p, 'utf8')): Uint8Array {
  const hex = read(path).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new RangeError('SEAL_RACE_SPONSOR_KEY_FILE: the file must hold the 32-byte secret key as 64 hex characters');
  return fromHex(hex);
}

type Row = Record<string, unknown>;

export class Sponsor {
  readonly #cfg: SponsorConfig;
  readonly #db: DatabaseSync;
  readonly #store: IdentityStore;
  readonly #reg: DepositRegistry;
  readonly #node: ChainNode;
  readonly #secret: Uint8Array;
  readonly #network: string;
  readonly #clock: () => number;
  readonly pk: Uint8Array;
  readonly address: string;
  /** Funds in progress (a coin is being built): counted against the concurrency cap. */
  #funding = 0;
  /** Last balance read (sompi), for metrics. */
  balance = 0n;

  constructor(cfg: SponsorConfig, secret: Uint8Array, deps: { db: DatabaseSync; store: IdentityStore; registry: DepositRegistry; node: ChainNode; network: string; clock?: () => number }) {
    this.#cfg = cfg;
    this.#secret = secret;
    this.#db = deps.db;
    this.#store = deps.store;
    this.#reg = deps.registry;
    this.#node = deps.node;
    this.#network = deps.network;
    this.#clock = deps.clock ?? Date.now;
    this.pk = xOnlyPublicKey(secret);
    this.address = p2pkAddress(this.pk, deps.network);
    deps.db.exec(SCHEMA);
  }

  #row(): Row {
    return this.#db.prepare('SELECT * FROM sponsor WHERE id = 1').get() as Row;
  }

  get halted(): string | null {
    const r = this.#row();
    return Number(r['halted']) === 1 ? String(r['halt_reason'] ?? 'halted') : null;
  }

  get total(): number {
    return Number(this.#row()['total']);
  }

  #today(now: number): number {
    const r = this.#row();
    return String(r['day']) === new Date(now).toISOString().slice(0, 10) ? Number(r['today']) : 0;
  }

  #inFlight(): number {
    return this.#reg.open().filter((d) => d.sponsored).length + this.#funding;
  }

  /** Would this address, from this IP, get a sponsored race now? (No funds are checked here: `fund` does.) */
  offer(address: string, ip: string, now: number = this.#clock()): SponsorRefusal | null {
    if (this.halted !== null) return 'halted';
    if (this.total >= this.#cfg.total) return 'used-up';
    if (this.#today(now) >= this.#cfg.daily) return 'daily';
    if (this.#inFlight() >= this.#cfg.concurrent) return 'busy';
    if (!this.#store.sponsorEligible(address)) return 'address';
    const ipRow = this.#db.prepare('SELECT at FROM sponsor_ips WHERE ip = ?').get(ip) as Row | undefined;
    if (ipRow && now - Number(ipRow['at']) < this.#cfg.perIpMs) return 'ip';
    return null;
  }

  /**
   * Check the sponsor wallet for spends we did not make (the halt rule), remember what we see, and return its
   * spendable UTXOs (accepted and our own pending change).
   */
  async reconcile(): Promise<NodeUtxo[]> {
    const [acc, pend] = await Promise.all([this.#node.utxos([this.address]), this.#node.pendingOutputs([this.address])]);
    const now = [...acc, ...pend].filter((u) => u.address === this.address);
    const seenNow = new Set(now.map((u) => `${u.outpoint.txid}:${u.outpoint.index}`));
    const known = this.#db.prepare('SELECT outpoint, spent_by_us FROM sponsor_outpoints').all() as Row[];
    for (const k of known) {
      const op = String(k['outpoint']);
      if (Number(k['spent_by_us']) === 0 && !seenNow.has(op)) {
        this.#halt(`sponsor outpoint ${op} was spent by a transaction the server did not make`);
        return [];
      }
    }
    const ins = this.#db.prepare('INSERT OR IGNORE INTO sponsor_outpoints (outpoint) VALUES (?)');
    for (const op of seenNow) ins.run(op);
    // spent ones that are gone for good can be forgotten
    for (const k of known) if (Number(k['spent_by_us']) === 1 && !seenNow.has(String(k['outpoint']))) this.#db.prepare('DELETE FROM sponsor_outpoints WHERE outpoint = ?').run(String(k['outpoint']));
    this.balance = now.reduce((a, u) => a + u.amount, 0n);
    // spendable: not already spent by one of our own pending payments
    const spent = new Set((this.#db.prepare('SELECT outpoint FROM sponsor_outpoints WHERE spent_by_us = 1').all() as Row[]).map((k) => String(k['outpoint'])));
    return now.filter((u) => !spent.has(`${u.outpoint.txid}:${u.outpoint.index}`));
  }

  #halt(reason: string): void {
    this.#db.prepare('UPDATE sponsor SET halted = 1, halt_reason = ? WHERE id = 1').run(reason);
  }

  /**
   * Fund a sponsored coin for `address` with the tab's session key and deposit id: build the deposit payment from the
   * sponsor wallet, sign it, submit it, register the deposit (owner = the sponsor, 2 h expiry), mark the address.
   */
  async fund(input: { address: string; ip: string; sessionPk: string; depositId: string }): Promise<Deposit> {
    const now = this.#clock();
    const refusal = this.offer(input.address, input.ip, now);
    if (refusal) throw new DepositError(409, `sponsor-${refusal}`, 'no sponsored race available');
    this.#funding++;
    try {
      const utxos = await this.reconcile();
      if (this.halted !== null) throw new DepositError(409, 'sponsor-halted', 'no sponsored race available');
      const daa = await this.#node.virtualDaa();
      const expiry = expiryFor(daa, true);
      const state = this.#reg.parse({ address: input.address, txid: '00'.repeat(32), depositId: input.depositId, sessionPk: input.sessionPk, expiryDaa: expiry.toString() }, this.pk);
      const need = this.#cfg.coinSompi + 5_000_000n; // the coin plus a generous fee
      const picked: P2pkUtxo[] = [];
      let sum = 0n;
      for (const u of utxos.sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))) {
        if (sum >= need) break;
        picked.push({ outpoint: u.outpoint, amount: u.amount, spk: u.spk });
        sum += u.amount;
      }
      if (sum < need) throw new DepositError(409, 'sponsor-funds', 'no sponsored race available');
      const built = buildDepositFunding({ state, value: this.#cfg.coinSompi, funding: picked, changeSpk: p2pkScriptOf(this.pk) });
      let tx = built.tx;
      for (const s of built.toSign) tx = signInput(tx, s.index, this.#secret, this.pk);
      const mark = this.#db.prepare('INSERT INTO sponsor_outpoints (outpoint, spent_by_us) VALUES (?, 1) ON CONFLICT(outpoint) DO UPDATE SET spent_by_us = 1');
      for (const p of picked) mark.run(`${p.outpoint.txid}:${p.outpoint.index}`);
      try {
        await this.#node.submit(tx);
      } catch (e) {
        const unmark = this.#db.prepare('UPDATE sponsor_outpoints SET spent_by_us = 0 WHERE outpoint = ?');
        for (const p of picked) unmark.run(`${p.outpoint.txid}:${p.outpoint.index}`);
        throw new DepositError(503, 'node', `the sponsor payment was not taken: ${(e as Error).message}`);
      }
      // the counters move once the payment is in the node's mempool
      const day = new Date(now).toISOString().slice(0, 10);
      this.#db.prepare(`UPDATE sponsor SET total = total + 1, today = CASE WHEN day = ? THEN today + 1 ELSE 1 END, day = ? WHERE id = 1`).run(day, day);
      this.#db.prepare('INSERT OR REPLACE INTO sponsor_ips (ip, at) VALUES (?, ?)').run(input.ip, now);
      this.#store.markSponsored(input.address, now);
      return await this.#reg.register(
        { address: input.address, txid: built.txid, depositId: input.depositId, sessionPk: input.sessionPk, expiryDaa: expiry.toString() },
        { sponsoredBy: this.pk, virtualDaa: daa },
      );
    } finally {
      this.#funding--;
    }
  }

  /** Forget IPs older than the window. */
  prune(now: number = this.#clock()): void {
    this.#db.prepare('DELETE FROM sponsor_ips WHERE at < ?').run(now - this.#cfg.perIpMs);
  }

  get network(): string {
    return this.#network;
  }

  get pkHex(): string {
    return toHex(this.pk);
  }
}
