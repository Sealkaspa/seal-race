/**
 * The relay: a bounded queue of checked, signed transactions to our node, a hard ceiling on the
 * submit rate, acceptance tracking from the node's UTXO notifications and the landing time of every transaction.
 * Nothing here blocks the race loop: `enqueue` is synchronous and O(1), submits run on the event loop's idle time,
 * and every node call has a timeout (the node client's).
 *
 * The checks happen before `enqueue` (`checks.ts`); the relay only forwards. It feeds the ladder (submits, landings,
 * trouble) that picks each room's rung. Per-room bookkeeping (`room`) is where a stacked mode would hook in.
 */
import type { ChainTx } from '@kasseal/seal-race-net/chain';
import { TokenBucket } from '../../limits.ts';
import type { Ladder } from './ladder.ts';
import { NodeDown, NodeRejected } from './node.ts';
import type { ChainNode, UtxoChange } from './node.ts';

export type JobKind = 'batch' | 'chat' | 'emote' | 'refund' | 'sweep' | 'sponsor';

export interface RelayJob {
  readonly tx: ChainTx;
  readonly txid: string;
  readonly kind: JobKind;
  /** The room whose ladder this counts toward (null: sweep, sponsor, refunds outside a room). */
  readonly room: string | null;
  /** `txid:index` of the coin it spends (input 0): its removal from the UTXO set is the acceptance. */
  readonly spends: string;
  /** Its network fee in sompi (from the checks or the builder); the miners total counts it once it lands. */
  readonly fee?: bigint;
  /** The node took it into its mempool. */
  onSubmitted?(): void;
  /** Kaspa accepted it: ms from submit. */
  onLanded?(ms: number): void;
  /** The node refused it, the node was down, or it never landed: the caller rewinds the coin. */
  onLost?(why: 'rejected' | 'node-down' | 'dropped', detail: string): void;
}

interface InFlight {
  job: RelayJob;
  submittedAt: number;
}

export interface RelayOptions {
  queueMax: number;
  /** Hard ceiling on submits per second (above the ladder's cap: the ladder widens windows first). */
  ceilingTps: number;
  /** Concurrent submits in flight to the node. */
  maxInFlight?: number;
  /** A submitted transaction not accepted after this long is lost. */
  landTimeoutMs?: number;
  clock?: () => number;
}

export class ChainRelay {
  readonly #node: ChainNode;
  readonly #ladder: Ladder;
  readonly #o: Required<Omit<RelayOptions, 'clock'>>;
  readonly #clock: () => number;
  readonly #queue: RelayJob[] = [];
  #sending = 0;
  readonly #bucket: TokenBucket;
  /** Submitted, waiting for acceptance: by txid and by the outpoint they spend. */
  readonly #pending = new Map<string, InFlight>();
  readonly #bySpent = new Map<string, string>();
  /** Every landed job (the miners total, `totals.ts`). */
  onLand: ((job: RelayJob) => void) | null = null;
  readonly stats = { submitted: 0, landed: 0, rejected: 0, dropped: 0, nodeDown: 0, queueFull: 0, landingMs: [] as number[] };

  constructor(node: ChainNode, ladder: Ladder, o: RelayOptions) {
    this.#node = node;
    this.#ladder = ladder;
    this.#clock = o.clock ?? Date.now;
    this.#o = { maxInFlight: 32, landTimeoutMs: 60_000, ...o };
    this.#bucket = new TokenBucket(Math.max(1, Math.ceil(o.ceilingTps)), 1000 / Math.max(1, o.ceilingTps), this.#clock());
  }

  get queued(): number {
    return this.#queue.length;
  }

  get inFlight(): number {
    return this.#pending.size + this.#sending;
  }

  /** In flight for one spent outpoint chain: how many of a coin's records are not accepted yet. */
  pendingOf(predicate: (job: RelayJob) => boolean): number {
    let n = 0;
    for (const p of this.#pending.values()) if (predicate(p.job)) n++;
    for (const j of this.#queue) if (predicate(j)) n++;
    return n;
  }

  /** Queue a checked transaction; a refusal reason when it cannot be taken. */
  enqueue(job: RelayJob): 'queue-full' | 'node-down' | null {
    if (!this.#node.up) {
      this.stats.nodeDown++;
      if (job.room) this.#ladder.trouble(job.room, this.#clock());
      return 'node-down';
    }
    if (this.#queue.length >= this.#o.queueMax) {
      this.stats.queueFull++;
      if (job.room) this.#ladder.trouble(job.room, this.#clock());
      return 'queue-full';
    }
    this.#queue.push(job);
    this.pump();
    return null;
  }

  /** Send what the ceiling allows now (called on enqueue and by the server's chain timer). */
  pump(now: number = this.#clock()): void {
    while (this.#queue.length > 0 && this.#sending < this.#o.maxInFlight && this.#bucket.take(now)) {
      const job = this.#queue.shift()!;
      this.#send(job, now);
    }
  }

  #send(job: RelayJob, now: number): void {
    this.#sending++;
    this.#ladder.submitted(now);
    this.stats.submitted++;
    this.#node.submit(job.tx).then(
      () => {
        this.#sending--;
        this.#pending.set(job.txid, { job, submittedAt: now });
        this.#bySpent.set(job.spends, job.txid);
        job.onSubmitted?.();
      },
      (e: unknown) => {
        this.#sending--;
        const t = this.#clock();
        if (e instanceof NodeRejected) {
          this.stats.rejected++;
          // a spent coin is a lost race of the tab's chain (it rebuilds); a fee or "other" refusal is load
          if (job.room && e.kind !== 'invalid') this.#ladder.trouble(job.room, t);
          job.onLost?.('rejected', `${e.kind}: ${e.message}`);
        } else {
          this.stats.nodeDown++;
          if (job.room) this.#ladder.trouble(job.room, t);
          job.onLost?.('node-down', e instanceof NodeDown ? e.message : String(e));
        }
      },
    );
  }

  /** The node's UTXO notification: every spent outpoint we relayed a spender for has landed. */
  onUtxoChange(c: UtxoChange): void {
    const now = this.#clock();
    const landed = new Set<string>();
    for (const o of c.removed) {
      const txid = this.#bySpent.get(`${o.txid}:${o.index}`);
      if (txid) landed.add(txid);
    }
    for (const u of c.added) if (this.#pending.has(u.outpoint.txid)) landed.add(u.outpoint.txid);
    for (const txid of landed) {
      const p = this.#pending.get(txid);
      if (!p) continue;
      this.#pending.delete(txid);
      this.#bySpent.delete(p.job.spends);
      const ms = Math.max(0, now - p.submittedAt);
      this.stats.landed++;
      this.stats.landingMs.push(ms);
      if (this.stats.landingMs.length > 5_000) this.stats.landingMs.splice(0, 2_500);
      if (p.job.room) this.#ladder.landed(p.job.room, ms, now);
      this.onLand?.(p.job);
      p.job.onLanded?.(ms);
    }
  }

  /** Transactions that never landed are lost (call every few seconds). */
  expire(now: number = this.#clock()): void {
    for (const [txid, p] of this.#pending) {
      if (now - p.submittedAt < this.#o.landTimeoutMs) continue;
      this.#pending.delete(txid);
      this.#bySpent.delete(p.job.spends);
      this.stats.dropped++;
      if (p.job.room) this.#ladder.trouble(p.job.room, now);
      p.job.onLost?.('dropped', 'not accepted in time');
    }
  }

  /** The node is down: everything queued is lost now (the tab keeps its moves and sends a catch-up later). */
  flushDown(): void {
    for (const job of this.#queue.splice(0)) {
      this.stats.nodeDown++;
      job.onLost?.('node-down', 'node down');
    }
  }

  /** Landing p50 / p95 over the recent window (ms). */
  landingPercentiles(): { p50: number; p95: number } {
    const v = this.stats.landingMs.slice().sort((a, b) => a - b);
    if (v.length === 0) return { p50: 0, p95: 0 };
    return { p50: v[Math.floor(v.length / 2)]!, p95: v[Math.min(v.length - 1, Math.floor(0.95 * v.length))]! };
  }
}
