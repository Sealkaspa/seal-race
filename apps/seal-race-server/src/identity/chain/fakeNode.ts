/**
 * An in-memory Kaspa node for the test suite and the load and chaos tools (never a real network): a UTXO set, a
 * mempool that accepts chained transactions (a child of a pending parent), acceptance after a delay, UTXO-changed
 * notifications for watched addresses, and the failure modes the chaos run needs: down, slow (added latency on
 * every call), dropping a transaction, a cap on submits per second (the node's throughput).
 *
 * It checks what a node would refuse at the outpoint level (an unknown or already spent input, outputs above
 * inputs, a fee below the mass floor) but runs no script: the contract's rules are the covenant's job and the
 * relay's `checkDepositSpend`.
 */
import { addressOfScriptOn, massesOf, txidOf } from '@kasseal/seal-race-net/chain';
import type { ChainTx, Outpoint } from '@kasseal/seal-race-net/chain';
import { NodeDown, NodeRejected } from './node.ts';
import type { ChainNode, NodeUtxo, UtxoChange } from './node.ts';

const outpointKeyOf = (o: Outpoint): string => `${o.txid}:${o.index}`;

interface MempoolEntry {
  tx: ChainTx;
  txid: string;
  at: number;
  /** Accept no earlier than this (clock ms). */
  due: number;
}

export interface FakeNodeOptions {
  network?: string;
  /** Clock (ms); tests drive it. */
  clock?: () => number;
  /** Submit → accepted delay, ms (default 1,100: the measured tn10 p50). */
  acceptMs?: number;
  /** Added latency on every call, ms (the slow-node case). */
  latencyMs?: number;
  /** Most submits per second the node takes before answering "mempool full" (0 = no cap). */
  maxTps?: number;
  /** Starting virtual DAA score. */
  daa?: bigint;
}

export class FakeNode implements ChainNode {
  readonly network: string;
  readonly #clock: () => number;
  acceptMs: number;
  latencyMs: number;
  maxTps: number;
  /** Down: every call fails with NodeDown. */
  down = false;
  daa: bigint;
  readonly utxoSet = new Map<string, NodeUtxo>();
  readonly mempool = new Map<string, MempoolEntry>();
  /** Every transaction ever submitted and accepted (txid → tx), for assertions. */
  readonly accepted = new Map<string, ChainTx>();
  readonly submitted: { txid: string; at: number }[] = [];
  readonly #watched = new Set<string>();
  /** txids the node will lose (never accept, as a dropped transaction). */
  readonly dropping = new Set<string>();
  onChange: ((c: UtxoChange) => void) | null = null;
  onStatus: ((up: boolean) => void) | null = null;

  constructor(o: FakeNodeOptions = {}) {
    this.network = o.network ?? 'testnet-10';
    this.#clock = o.clock ?? Date.now;
    this.acceptMs = o.acceptMs ?? 1_100;
    this.latencyMs = o.latencyMs ?? 0;
    this.maxTps = o.maxTps ?? 0;
    this.daa = o.daa ?? 100_000_000n;
  }

  get up(): boolean {
    return !this.down;
  }

  /** Set down / up (fires onStatus). */
  setDown(down: boolean): void {
    if (this.down === down) return;
    this.down = down;
    this.onStatus?.(!down);
  }

  /** A funded output (a faucet, a wallet payment that is already accepted). */
  fund(spk: Uint8Array, amount: bigint, txid?: string, index = 0): NodeUtxo {
    const address = addressOfScriptOn(spk, this.network);
    if (!address) throw new Error('fake node: no address for this script');
    const u: NodeUtxo = { outpoint: { txid: txid ?? randomTxid(), index }, amount, spk, daaScore: this.daa, address };
    this.utxoSet.set(outpointKeyOf(u.outpoint), u);
    if (this.#watched.has(address)) this.onChange?.({ added: [u], removed: [] });
    return u;
  }

  async #gate(): Promise<void> {
    if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, this.latencyMs));
    if (this.down) throw new NodeDown('fake node down');
  }

  #pendingOutput(o: Outpoint): NodeUtxo | undefined {
    const e = this.mempool.get(o.txid);
    const out = e?.tx.outputs[o.index];
    if (!e || !out) return undefined;
    const address = addressOfScriptOn(out.spk, this.network) ?? '';
    return { outpoint: o, amount: out.value, spk: out.spk, daaScore: 0n, address };
  }

  #spentInMempool(o: Outpoint): boolean {
    const k = outpointKeyOf(o);
    for (const e of this.mempool.values()) if (e.tx.inputs.some((i) => outpointKeyOf(i.outpoint) === k)) return true;
    return false;
  }

  async submit(tx: ChainTx): Promise<string> {
    await this.#gate();
    const now = this.#clock();
    if (this.maxTps > 0) {
      const recent = this.submitted.filter((s) => now - s.at < 1_000).length;
      if (recent >= this.maxTps) throw new NodeRejected('other', 'mempool full (fake node rate)');
    }
    const txid = txidOf(tx);
    if (this.mempool.has(txid) || this.accepted.has(txid)) throw new NodeRejected('other', `transaction ${txid} already in the mempool`);
    let sumIn = 0n;
    for (const i of tx.inputs) {
      const u = this.utxoSet.get(outpointKeyOf(i.outpoint)) ?? this.#pendingOutput(i.outpoint);
      if (!u) throw new NodeRejected('orphan', `missing outpoint ${outpointKeyOf(i.outpoint)}`);
      if (this.#spentInMempool(i.outpoint)) throw new NodeRejected('spent', `outpoint ${outpointKeyOf(i.outpoint)} already spent by a mempool transaction`);
      if (u.amount !== i.amount) throw new NodeRejected('invalid', 'input amount does not match the UTXO');
      sumIn += u.amount;
    }
    const sumOut = tx.outputs.reduce((a, o) => a + o.value, 0n);
    if (sumOut > sumIn) throw new NodeRejected('invalid', 'outputs above inputs');
    if (sumIn - sumOut < massesOf(tx).minFee) throw new NodeRejected('fee', 'fee below the minimum relay fee');
    if (tx.lockTime !== 0n && tx.lockTime >= this.daa) throw new NodeRejected('invalid', 'lock time not reached');
    this.submitted.push({ txid, at: now });
    if (this.submitted.length > 10_000) this.submitted.splice(0, 5_000);
    this.mempool.set(txid, { tx, txid, at: now, due: now + this.acceptMs });
    return txid;
  }

  /**
   * Accept every mempool transaction that is due and whose parents are accepted (the no-parent rule: a child lands at
   * the next round after its parent). Call from the test clock or a timer. Returns the txids accepted.
   */
  step(now: number = this.#clock()): string[] {
    const done: string[] = [];
    const change = { added: [] as NodeUtxo[], removed: [] as Outpoint[] };
    for (const e of [...this.mempool.values()].sort((a, b) => a.at - b.at)) {
      if (e.due > now || this.dropping.has(e.txid)) continue;
      if (e.tx.inputs.some((i) => !this.utxoSet.has(outpointKeyOf(i.outpoint)))) continue; // parent still pending
      this.mempool.delete(e.txid);
      for (const i of e.tx.inputs) {
        const k = outpointKeyOf(i.outpoint);
        const u = this.utxoSet.get(k)!;
        this.utxoSet.delete(k);
        if (this.#watched.has(u.address)) change.removed.push(i.outpoint);
      }
      e.tx.outputs.forEach((o, index) => {
        const address = addressOfScriptOn(o.spk, this.network) ?? '';
        const u: NodeUtxo = { outpoint: { txid: e.txid, index }, amount: o.value, spk: o.spk, daaScore: this.daa, address };
        this.utxoSet.set(outpointKeyOf(u.outpoint), u);
        if (this.#watched.has(address)) change.added.push(u);
      });
      this.accepted.set(e.txid, e.tx);
      done.push(e.txid);
    }
    if (done.length > 0 && (change.added.length > 0 || change.removed.length > 0)) this.onChange?.(change);
    return done;
  }

  /** Run `step` until nothing more lands (the clock advanced far enough). */
  settle(now: number = this.#clock()): string[] {
    const all: string[] = [];
    for (;;) {
      const d = this.step(now);
      if (d.length === 0) return all;
      all.push(...d);
    }
  }

  /** Lose a mempool transaction (and its descendants stay orphaned), as a dropped transaction. */
  drop(txid: string): void {
    this.mempool.delete(txid);
    this.dropping.delete(txid);
  }

  /**
   * A transaction's output addresses by index (the whole-transaction lookup of a deposit registration, as the Kaspa
   * REST API answers it in production): from the mempool, the accepted transactions, or the funded outputs that name
   * the txid; null when the node never saw it.
   */
  async txOutputs(txid: string): Promise<(string | null)[] | null> {
    await this.#gate();
    const tx = this.mempool.get(txid)?.tx ?? this.accepted.get(txid);
    if (tx) return tx.outputs.map((o) => addressOfScriptOn(o.spk, this.network) ?? null);
    const out: (string | null)[] = [];
    for (const u of this.utxoSet.values()) if (u.outpoint.txid === txid) out[u.outpoint.index] = u.address;
    return out.length === 0 ? null : Array.from(out, (a) => a ?? null);
  }

  async utxos(addresses: readonly string[]): Promise<NodeUtxo[]> {
    await this.#gate();
    const want = new Set(addresses);
    return [...this.utxoSet.values()].filter((u) => want.has(u.address));
  }

  async pendingOutputs(addresses: readonly string[]): Promise<NodeUtxo[]> {
    await this.#gate();
    const want = new Set(addresses);
    const out: NodeUtxo[] = [];
    for (const e of this.mempool.values()) {
      e.tx.outputs.forEach((o, index) => {
        const address = addressOfScriptOn(o.spk, this.network) ?? '';
        if (want.has(address)) out.push({ outpoint: { txid: e.txid, index }, amount: o.value, spk: o.spk, daaScore: 0n, address });
      });
    }
    return out;
  }

  async virtualDaa(): Promise<bigint> {
    await this.#gate();
    return this.daa;
  }

  watch(addresses: readonly string[]): void {
    for (const a of addresses) this.#watched.add(a);
  }

  unwatch(addresses: readonly string[]): void {
    for (const a of addresses) this.#watched.delete(a);
  }

  get watchedCount(): number {
    return this.#watched.size;
  }

  close(): void {}
}

function randomTxid(): string {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
