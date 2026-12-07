/**
 * The coins of a deposit (`coin.ts`). A deposit is up to 3 coins at one
 * RaceDeposit address; each is its own chain of records. A record spends its coin, and a child cannot be accepted in
 * the same block as its parent, so one coin lands about one record every 1.1 s: the tab sends each move from the next
 * free coin (round robin: a coin with nothing pending first, else the one whose oldest pending record is oldest).
 *
 * `CoinChain`: one coin. Each record spends its newest coin (accepted or still pending: a child of a pending parent
 * lands right after it), so nothing waits; `base` is the last coin Kaspa accepted, the point a dropped chain rebuilds
 * from. `CoinPool`: the deposit's coins. Pure.
 */
import type { DepositCoin } from '@kasseal/seal-race-net/chain';
import { MIN_KEEP } from './money.ts';

export type Coin = DepositCoin;

export interface Pending<M = unknown> {
  txid: string;
  /** The coin this record created. */
  coin: Coin;
  fee: bigint;
  sentAt: number;
  meta: M;
}

export class CoinChain<M = unknown> {
  /** The funding output this chain started from. */
  readonly slot: number;
  /** The newest coin (what the next record spends). */
  head: Coin;
  /** The last coin Kaspa accepted. */
  base: Coin;
  pending: Pending<M>[] = [];
  /** A withdraw / refund took the whole coin: nothing more chains on it. */
  closed = false;

  constructor(coin: Coin, slot = 0) {
    this.head = coin;
    this.base = coin;
    this.slot = slot;
  }

  /** The output value of the next record paying `fee`, or null when it would go below the floor. */
  next(fee: bigint): { outValue: bigint } | null {
    const out = this.head.value - fee;
    return !this.closed && out >= MIN_KEEP ? { outValue: out } : null;
  }

  /** A record was handed to the node: its coin is the new head. */
  push(txid: string, coin: Coin, fee: bigint, sentAt: number, meta: M): void {
    this.pending.push({ txid, coin, fee, sentAt, meta });
    this.head = coin;
  }

  /** Kaspa accepted `txid` (and with it every parent before it). Returns the records that landed, oldest first. */
  accepted(txid: string): Pending<M>[] {
    const i = this.pending.findIndex((p) => p.txid === txid);
    if (i < 0) return [];
    const landed = this.pending.splice(0, i + 1);
    this.base = landed[landed.length - 1]!.coin;
    return landed;
  }

  /** `txid` will never land: it and every record after it are lost; the chain goes on from the coin before it. */
  dropped(txid: string): Pending<M>[] {
    const i = this.pending.findIndex((p) => p.txid === txid);
    if (i < 0) return [];
    const lost = this.pending.splice(i);
    this.head = i > 0 ? this.pending[i - 1]!.coin : this.base;
    return lost;
  }

  /** The coin's whole value is leaving (withdraw / refund): nothing more may chain on it. */
  close(): void {
    this.pending = [];
    this.closed = true;
  }
}

/** Records waiting for Kaspa per coin before the tab merges the next moves into a catch-up record. */
export const PENDING_PER_COIN = 2;

export class CoinPool<M = unknown> {
  readonly chains: CoinChain<M>[];

  /** `slots`: each coin's funding output index (default 0, 1, 2…). */
  constructor(coins: readonly Coin[], slots?: readonly number[]) {
    this.chains = coins.map((c, i) => new CoinChain<M>(c, slots?.[i] ?? i));
  }

  /** Every open coin's newest value, summed (what the deposit holds now). */
  get value(): bigint {
    return this.chains.reduce((a, c) => a + (c.closed ? 0n : c.head.value), 0n);
  }

  /** The open coins' newest values (the gate's input). */
  values(): bigint[] {
    return this.chains.filter((c) => !c.closed).map((c) => c.head.value);
  }

  /** Records waiting for Kaspa, over every coin. */
  get pending(): number {
    return this.chains.reduce((a, c) => a + c.pending.length, 0);
  }

  /** How many more records the coins take now before the tab merges (every coin up to PENDING_PER_COIN). */
  get freeSlots(): number {
    return this.chains.reduce((a, c) => a + (c.closed ? 0 : Math.max(0, PENDING_PER_COIN - c.pending.length)), 0);
  }

  /** The records the batcher may count as waiting (its cap is `capacity`). */
  get capacity(): number {
    return this.chains.filter((c) => !c.closed).length * PENDING_PER_COIN;
  }

  /**
   * The coin for the next record paying `fee`: a coin that can pay it, with the fewest records pending; among equals
   * the one whose last record went out longest ago (round robin). Null when no coin can pay it.
   */
  pick(fee: bigint, perCoinCap = Infinity): CoinChain<M> | null {
    let best: CoinChain<M> | null = null;
    let bestKey = [Infinity, Infinity];
    for (const c of this.chains) {
      if (!c.next(fee) || c.pending.length >= perCoinCap) continue;
      const last = c.pending.length ? c.pending[c.pending.length - 1]!.sentAt : -Infinity;
      const key = [c.pending.length, last];
      if (key[0]! < bestKey[0]! || (key[0] === bestKey[0] && key[1]! < bestKey[1]!)) { best = c; bestKey = key; }
    }
    return best;
  }

  /** The coin chain a record txid belongs to (pending), if any. */
  chainOf(txid: string): CoinChain<M> | undefined {
    return this.chains.find((c) => c.pending.some((p) => p.txid === txid));
  }

  /** The oldest record still waiting, over every coin. */
  oldest(filter: (p: Pending<M>) => boolean = () => true): Pending<M> | undefined {
    let o: Pending<M> | undefined;
    for (const c of this.chains) for (const p of c.pending) if (filter(p) && (!o || p.sentAt < o.sentAt)) o = p;
    return o;
  }

  get closed(): boolean {
    return this.chains.every((c) => c.closed);
  }
}
