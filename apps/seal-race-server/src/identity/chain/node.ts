/**
 * The game server's link to its own Kaspa node: submit a transaction, read UTXOs and
 * pending outputs of a few addresses, the virtual DAA score, and UTXO-changed notifications for the deposits in play.
 * Everything that calls it is asynchronous and bounded: a stuck node can never slow a race tick.
 *
 * `ChainNode` is the interface the relay, the deposit registry, the sweep and the sponsor use. Two implementations:
 *   - `WrpcJsonNode`: rusty-kaspa's wRPC with JSON encoding over `ws` (already a dependency). The method names and
 *     JSON field shapes below are this module's best reading of rusty-kaspa's wRPC JSON; checked on testnet-10
 *     settles them, and every mapping lives in `fromRpc*` / `toRpcTransaction` so the fix is local. Never used in tests.
 *   - `FakeNode` (`fakeNode.ts`): an in-memory UTXO set and mempool with acceptance delays, down and slow modes, for
 *     the test suite and the load and chaos tools.
 */
import { WebSocket } from 'ws';
import { addressOfScriptOn, fromHex, scriptOfAddress, toRpcTransaction, txidOf } from '@kasseal/seal-race-net/chain';
import type { ChainTx, Outpoint } from '@kasseal/seal-race-net/chain';

export interface NodeUtxo {
  readonly outpoint: Outpoint;
  readonly amount: bigint;
  /** Version 0 script. */
  readonly spk: Uint8Array;
  /** The accepting block's DAA score; 0 for a mempool output. */
  readonly daaScore: bigint;
  readonly address: string;
}

export interface UtxoChange {
  readonly added: readonly NodeUtxo[];
  readonly removed: readonly Outpoint[];
}

/** The node is unreachable, or did not answer in time: nothing can be said about the request. */
export class NodeDown extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NodeDown';
  }
}

/** The node answered with a refusal. `kind` sorts the common ones. */
export class NodeRejected extends Error {
  readonly kind: 'spent' | 'orphan' | 'fee' | 'invalid' | 'other';
  constructor(kind: NodeRejected['kind'], message: string) {
    super(message);
    this.name = 'NodeRejected';
    this.kind = kind;
  }
}

export interface ChainNode {
  /** Connected and answering. */
  readonly up: boolean;
  /** Submit a signed transaction; resolves with its txid. Rejects with `NodeRejected` or `NodeDown`. */
  submit(tx: ChainTx): Promise<string>;
  /** Accepted UTXOs of these addresses (the node's UTXO index). */
  utxos(addresses: readonly string[]): Promise<NodeUtxo[]>;
  /** Outputs of mempool transactions paying these addresses (daaScore 0). */
  pendingOutputs(addresses: readonly string[]): Promise<NodeUtxo[]>;
  virtualDaa(): Promise<bigint>;
  /** Start / stop UTXO-changed notifications for these addresses. */
  watch(addresses: readonly string[]): void;
  unwatch(addresses: readonly string[]): void;
  /** UTXO changes of watched addresses (acceptance). */
  onChange: ((c: UtxoChange) => void) | null;
  /** Up / down transitions. */
  onStatus: ((up: boolean) => void) | null;
  close(): void;
}

/** Sort a node's refusal text (rusty-kaspa mempool rule errors). */
export function classifyRejection(message: string): NodeRejected['kind'] {
  const m = message.toLowerCase();
  if (/already spent|double spend|spent by|in the mempool spends/.test(m)) return 'spent';
  if (/orphan|missing outpoint|not found in utxo/.test(m)) return 'orphan';
  if (/fee|mass|minimum relay/.test(m)) return 'fee';
  if (/script|signature|invalid|lock ?time|budget/.test(m)) return 'invalid';
  return 'other';
}

// ---------------------------------------------------------------- wRPC JSON

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** How often watched addresses are polled. */
const POLL_MS = 1_000;

/**
 * wRPC JSON client: one socket, request ids, a timeout per call, reconnect with backoff.
 *
 * Watched addresses are POLLED (getUtxosByAddresses about once a second, the set diffed into `onChange`), not
 * subscribed: on rusty-kaspa 2.1.0's JSON wRPC every `subscribe*` call closes the socket (code 1006) and
 * `notifyUtxosChanged` is "method not found" (testnet-10 run), which kept the link flapping twice a second.
 * The get calls all work. A failed poll never takes the link down.
 */
export class WrpcJsonNode implements ChainNode {
  readonly #url: string;
  readonly #network: string;
  readonly #timeoutMs: number;
  readonly #log: (line: string) => void;
  #ws: WebSocket | null = null;
  #up = false;
  #closed = false;
  #nextId = 1;
  #backoff = 500;
  readonly #pending = new Map<number, Pending>();
  readonly #watched = new Set<string>();
  /** The last polled UTXOs per watched address (outpoint key -> UTXO). */
  readonly #seen = new Map<string, Map<string, NodeUtxo>>();
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #polling = false;
  onChange: ((c: UtxoChange) => void) | null = null;
  onStatus: ((up: boolean) => void) | null = null;

  constructor(url: string, network: string, timeoutMs = 5_000, log: (line: string) => void = () => {}) {
    this.#url = url;
    this.#network = network;
    this.#timeoutMs = timeoutMs;
    this.#log = log;
    this.#connect();
    this.#pollTimer = setInterval(() => void this.#poll(), POLL_MS);
    this.#pollTimer.unref?.();
  }

  /** One poll of every watched address: what appeared and what went since the last poll. */
  async #poll(): Promise<void> {
    if (this.#polling || !this.#up || this.#watched.size === 0) return;
    this.#polling = true;
    try {
      const addrs = [...this.#watched];
      const now = await this.utxos(addrs);
      const byAddr = new Map<string, Map<string, NodeUtxo>>(addrs.map((a) => [a, new Map()]));
      for (const u of now) byAddr.get(u.address)?.set(`${u.outpoint.txid}:${u.outpoint.index}`, u);
      const added: NodeUtxo[] = [];
      const removed: Outpoint[] = [];
      for (const [a, cur] of byAddr) {
        if (!this.#watched.has(a)) continue; // unwatched while the call was out
        const prev = this.#seen.get(a);
        for (const [k, u] of cur) if (!prev?.has(k)) added.push(u);
        if (prev) for (const [k, u] of prev) if (!cur.has(k)) removed.push(u.outpoint);
        this.#seen.set(a, cur);
      }
      if (added.length > 0 || removed.length > 0) this.onChange?.({ added, removed });
    } catch (e) {
      this.#log(`node: poll failed: ${(e as Error).message}`);
    } finally {
      this.#polling = false;
    }
  }

  get up(): boolean {
    return this.#up;
  }

  #setUp(v: boolean): void {
    if (this.#up === v) return;
    this.#up = v;
    this.onStatus?.(v);
  }

  #connect(): void {
    if (this.#closed) return;
    const ws = new WebSocket(this.#url, { handshakeTimeout: this.#timeoutMs });
    this.#ws = ws;
    ws.on('open', () => {
      this.#backoff = 500;
      this.#setUp(true);
    });
    ws.on('message', (data) => this.#onMessage(data.toString()));
    ws.on('close', () => {
      this.#setUp(false);
      for (const [id, p] of this.#pending) {
        clearTimeout(p.timer);
        p.reject(new NodeDown('node connection closed'));
        this.#pending.delete(id);
      }
      if (!this.#closed) setTimeout(() => this.#connect(), this.#backoff).unref?.();
      this.#backoff = Math.min(30_000, this.#backoff * 2);
    });
    ws.on('error', (e) => this.#log(`node: ${e.message}`));
  }

  #onMessage(text: string): void {
    let m: { id?: number; method?: string; params?: unknown; error?: { message?: string } | string };
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof m.id === 'number' && this.#pending.has(m.id)) {
      const p = this.#pending.get(m.id)!;
      this.#pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error !== undefined && m.error !== null) {
        const msg = typeof m.error === 'string' ? m.error : String(m.error.message ?? 'node error');
        p.reject(new NodeRejected(classifyRejection(msg), msg));
      } else p.resolve(m.params);
      return;
    }
    if (m.method === 'utxosChangedNotification' || m.method === 'notifyUtxosChanged') {
      const p = (m.params ?? {}) as { added?: unknown[]; removed?: unknown[] };
      this.onChange?.({
        added: (p.added ?? []).map((u) => fromRpcUtxo(u, this.#network)).filter((u): u is NodeUtxo => u !== null),
        removed: (p.removed ?? []).map((u) => fromRpcUtxo(u, this.#network)?.outpoint).filter((o): o is Outpoint => o !== undefined),
      });
    }
  }

  #call(method: string, params: unknown): Promise<unknown> {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new NodeDown('node not connected'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new NodeDown(`node: ${method} timed out`));
      }, this.#timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async submit(tx: ChainTx): Promise<string> {
    const r = (await this.#call('submitTransaction', { transaction: toRpcTransaction(tx), allowOrphan: false })) as { transactionId?: string } | null;
    return String(r?.transactionId ?? txidOf(tx));
  }

  async utxos(addresses: readonly string[]): Promise<NodeUtxo[]> {
    const r = (await this.#call('getUtxosByAddresses', { addresses })) as { entries?: unknown[] } | null;
    return (r?.entries ?? []).map((u) => fromRpcUtxo(u, this.#network)).filter((u): u is NodeUtxo => u !== null);
  }

  async pendingOutputs(addresses: readonly string[]): Promise<NodeUtxo[]> {
    const r = (await this.#call('getMempoolEntriesByAddresses', { addresses, includeOrphanPool: false, filterTransactionPool: false })) as { entries?: unknown[] } | null;
    const out: NodeUtxo[] = [];
    const want = new Set(addresses);
    for (const e of r?.entries ?? []) {
      const receiving = ((e as { receiving?: unknown[] }).receiving ?? []) as { transaction?: unknown }[];
      for (const m of receiving) out.push(...outputsOfRpcTx(m.transaction, this.#network).filter((u) => want.has(u.address)));
    }
    return out;
  }

  async virtualDaa(): Promise<bigint> {
    const r = (await this.#call('getBlockDagInfo', {})) as { virtualDaaScore?: unknown } | null;
    if (r?.virtualDaaScore === undefined) throw new NodeDown('node: no virtual DAA score');
    return BigInt(String(r.virtualDaaScore));
  }

  watch(addresses: readonly string[]): void {
    for (const a of addresses) this.#watched.add(a); // the next poll reports what they hold
  }

  unwatch(addresses: readonly string[]): void {
    for (const a of addresses) {
      this.#watched.delete(a);
      this.#seen.delete(a);
    }
  }

  close(): void {
    this.#closed = true;
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    this.#ws?.terminate();
  }
}

/** One `RpcUtxosByAddressesEntry` (`{ address, outpoint: { transactionId, index }, utxoEntry: { amount, scriptPublicKey, blockDaaScore } }`). */
export function fromRpcUtxo(u: unknown, network: string): NodeUtxo | null {
  const e = u as { address?: string; outpoint?: { transactionId?: string; index?: number }; utxoEntry?: { amount?: unknown; scriptPublicKey?: unknown; blockDaaScore?: unknown } };
  if (!e?.outpoint?.transactionId || typeof e.outpoint.index !== 'number' || !e.utxoEntry) return null;
  const spk = scriptOfRpc(e.utxoEntry.scriptPublicKey);
  const address = e.address ?? (spk ? addressOfScriptOn(spk, network) : undefined);
  if (!spk || !address) return null;
  return {
    outpoint: { txid: e.outpoint.transactionId, index: e.outpoint.index }, amount: BigInt(String(e.utxoEntry.amount ?? 0)), spk,
    daaScore: BigInt(String(e.utxoEntry.blockDaaScore ?? 0)), address,
  };
}

/** A script public key as RPC JSON gives it: `{ version, script }` or the hex string `vvvv<script>`. */
function scriptOfRpc(s: unknown): Uint8Array | null {
  if (typeof s === 'string' && /^([0-9a-f]{2})+$/i.test(s) && s.length > 4) return fromHex(s.slice(4));
  const o = s as { version?: number; script?: string } | null;
  if (o && typeof o.script === 'string') return fromHex(o.script);
  return null;
}

function outputsOfRpcTx(t: unknown, network: string): NodeUtxo[] {
  const tx = t as { outputs?: { value?: unknown; scriptPublicKey?: unknown }[]; verboseData?: { transactionId?: string } } | undefined;
  const txid = tx?.verboseData?.transactionId;
  if (!tx || !txid) return [];
  const out: NodeUtxo[] = [];
  (tx.outputs ?? []).forEach((o, index) => {
    const spk = scriptOfRpc(o.scriptPublicKey);
    const address = spk ? addressOfScriptOn(spk, network) : undefined;
    if (spk && address) out.push({ outpoint: { txid, index }, amount: BigInt(String(o.value ?? 0)), spk, daaScore: 0n, address });
  });
  return out;
}

/** Every address a transaction pays (for watching a deposit's owner on a refund). */
export function addressesPaid(tx: ChainTx, network: string): string[] {
  return tx.outputs.map((o) => addressOfScriptOn(o.spk, network)).filter((a): a is string => a !== undefined);
}

export { scriptOfAddress };

/** No node configured (SEAL_RACE_NODE_WRPC empty): always down, so nothing is relayed and every race runs unrecorded. */
export class NoNode implements ChainNode {
  readonly up = false;
  onChange: ((c: UtxoChange) => void) | null = null;
  onStatus: ((up: boolean) => void) | null = null;
  submit(): Promise<string> {
    return Promise.reject(new NodeDown('no node configured'));
  }
  utxos(): Promise<NodeUtxo[]> {
    return Promise.reject(new NodeDown('no node configured'));
  }
  pendingOutputs(): Promise<NodeUtxo[]> {
    return Promise.reject(new NodeDown('no node configured'));
  }
  virtualDaa(): Promise<bigint> {
    return Promise.reject(new NodeDown('no node configured'));
  }
  watch(): void {}
  unwatch(): void {}
  close(): void {}
}
