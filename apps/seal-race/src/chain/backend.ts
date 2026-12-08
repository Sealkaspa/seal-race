/**
 * Where Race on Kaspa's transactions go: one interface, two implementations.
 *
 * - `ServerBackend` (the real route): the game server's `/play/deposit*` routes for the deposit, the socket's
 *   `chainTx` / `chainAck` / `chainLanded` for records, chat lines and emotes, `POST /play/deposit/withdraw` for a coin's
 *   withdraw. The server runs `checkDepositSpend` and relays to its node. Locally the node is the server's fake node
 *   (`SEAL_RACE_DEV_FAKE_NODE=1`, `pnpm -C apps/seal-race-server dev:chain`).
 * - `FakeBackend` (client-only dev): the in-page fake chain (`fakeChain.ts`), used when the server's chain is off.
 *
 * The wallet: with the dev stand-in wallet (`?fakewallet=1`) the funding and "Get it back now" are built here from
 * the wallet's coins and signed with its throwaway key (its test signing), after the fake wallet's window. A real
 * extension pays a one-coin deposit with its ordinary send; multi-coin funding and reclaim through a real wallet need
 * PSKT signing, which testnet-10 settles.
 */
import type { ClientMsg, DepositWire, ServerMsg } from '@kasseal/seal-race-net';
import { depositAddress, fromWire, p2pkScriptOf, scriptOfAddress, toHex, toWire, xOnlyOfP2pkScript } from '@kasseal/seal-race-net/chain';
import type { ChainTx, DepositCoin, DepositState, DepositTxKind, P2pkUtxo } from '@kasseal/seal-race-net/chain';
import { fundingTx, reclaimTx, signWallet } from './build.ts';
import type { FakeChain } from './fakeChain.ts';
import { fakeChain, fakeWalletCoins } from './fakeRuntime.ts';
import { chainApi, devChainApi } from '../identity/api.ts';
import { payWithWallet } from '../identity/wallets.ts';
import type { WalletAccount } from '../identity/wallets.ts';

export type SendKind = 'batch' | 'chat' | 'emote' | 'refund';
export type Ack = { ok: true; txid: string } | { ok: false; code: 'node-down' | 'refused'; detail: string };
export type BackendEvent = { type: 'accepted'; txid: string; ms: number } | { type: 'dropped'; txid: string; detail?: string } | { type: 'landed-line'; seq: number; txid: string; ms: number }
  /** An emote record landed in this room (anyone's): its sender's player id and the emotes' seqs. */
  | { type: 'landed-emotes'; from: string; seqs: readonly number[]; txid: string; ms: number };

export interface FundRequest {
  state: DepositState;
  amount: bigint;
  coins: number;
  owner: string;
  /** The dev stand-in wallet's key (null: a real extension pays with its own window). */
  walletSk: Uint8Array | null;
  account: WalletAccount | null;
}

export interface OpenCoin { coin: DepositCoin; slot: number; accepted: boolean }

/** An open deposit of this player that this tab does not play with: its amount and when it comes back by itself. */
export interface OtherDeposit { address: string; value: bigint; expiryDaa: bigint }

/** The wallet paid (`txid`) but the game server did not record the deposit: the caller keeps the key and retries. */
export class FundPaidError extends Error {
  readonly txid: string;
  constructor(txid: string, message: string) {
    super(message);
    this.txid = txid;
  }
}

export interface ChainBackend {
  readonly kind: 'fake' | 'server';
  /** The node's virtual DAA score now (about). */
  daa(): Promise<bigint>;
  /** Pay and register a deposit. A real wallet may pay fewer coins than asked (one): `coins` is what was paid. */
  fund(r: FundRequest): Promise<{ txid: string; coins: DepositCoin[] }>;
  /** Relay a record, a chat line or one coin's withdraw. */
  send(kind: SendKind, tx: ChainTx, meta: { race?: number; seq?: number }): Ack | Promise<Ack>;
  /** The open coins of a deposit this tab holds the key for (resume after a reload). */
  coins(state: DepositState, address: string, funding: readonly string[]): Promise<OpenCoin[]>;
  /** The owner's open deposits other than `mine` (another browser or device, or kept aside in this one). */
  elsewhere(owner: string, mine: string | null): Promise<OtherDeposit[]>;
  /** "Get it back now" for every coin of that deposit (one wallet approval in the fake wallet). */
  reclaim(owner: string, address: string, walletSk: Uint8Array | null): Promise<{ value: bigint; txids: string[] }>;
  on(cb: (e: BackendEvent) => void): () => void;
  /** The server's sponsored first race, or null. */
  sponsored?(sessionPk: string, depositId: string): Promise<DepositWire>;
  serverMsg?(m: ServerMsg): void;
}

const kindOf = (k: SendKind, tx: ChainTx): DepositTxKind => (k === 'refund' ? (tx.lockTime > 0n ? 'refundExpired' : 'withdraw') : 'record');

// ------------------------------------------------------------------ the in-page fake chain

export class FakeBackend implements ChainBackend {
  readonly kind = 'fake' as const;
  readonly chain: FakeChain;
  readonly #network: string;
  constructor(network: string) {
    this.#network = network;
    this.chain = fakeChain(network);
  }

  async daa(): Promise<bigint> {
    return BigInt(this.chain.daaScore());
  }

  #walletUtxos(owner: string): P2pkUtxo[] {
    const spk = p2pkScriptOf(xOnly(owner));
    return fakeWalletCoins(this.chain, owner).filter((c) => c.accepted).map((c) => ({ outpoint: c.outpoint, amount: c.value, spk }));
  }

  async fund(r: FundRequest): Promise<{ txid: string; coins: DepositCoin[] }> {
    const address = this.chain.registerDeposit({ sessionPk: toHex(r.state.sessionKey), ownerPk: toHex(r.state.ownerPk), nonce: toHex(r.state.depositId), expiryDaa: Number(r.state.expiryDaa) });
    if (address !== depositAddress(r.state, this.#network)) throw new Error('The deposit address does not match the contract build.');
    const b = fundingTx(r.state, r.amount, r.coins, pick(this.#walletUtxos(r.owner), r.amount + 30_000_000n), p2pkScriptOf(r.state.ownerPk));
    const tx = r.walletSk ? signWallet(b.tx, r.walletSk) : b.tx;
    const res = this.chain.submitDeposit('deposit', tx);
    if (!res.ok) throw new Error(res.detail);
    return { txid: res.txid, coins: [...b.coins!] };
  }

  send(kind: SendKind, tx: ChainTx): Ack {
    const r = this.chain.submitDeposit(kindOf(kind, tx), tx);
    return r.ok ? r : { ok: false, code: r.code === 'node-down' ? 'node-down' : 'refused', detail: r.detail };
  }

  async coins(state: DepositState, _address: string, funding: readonly string[]): Promise<OpenCoin[]> {
    const out: OpenCoin[] = [];
    funding.forEach((f, slot) => {
      const [txid, index] = f.split(':');
      const c = this.chain.follow({ txid: txid!, index: Number(index) });
      if (c) out.push({ coin: { outpoint: c.outpoint, value: c.value, state }, slot, accepted: c.accepted });
    });
    return out;
  }

  async elsewhere(owner: string, mine: string | null): Promise<OtherDeposit[]> {
    return this.chain.depositsOf(toHex(xOnly(owner))).filter((d) => d.address !== mine).map((d) => ({ address: d.address, value: d.value, expiryDaa: BigInt(d.params.expiryDaa) }));
  }

  async reclaim(owner: string, address: string, walletSk: Uint8Array | null): Promise<{ value: bigint; txids: string[] }> {
    const d = this.chain.depositsOf(toHex(xOnly(owner))).find((x) => x.address === address);
    if (!d) return { value: 0n, txids: [] };
    const state: DepositState = { sessionKey: fromHexS(d.params.sessionPk), ownerPk: fromHexS(d.params.ownerPk), depositId: fromHexS(d.params.nonce), expiryDaa: BigInt(d.params.expiryDaa) };
    const txids: string[] = [];
    let value = 0n;
    let pool = this.#walletUtxos(owner);
    for (const u of this.chain.utxosOf(address)) {
      const own = pool.shift();
      if (!own) break;
      const b = reclaimTx({ outpoint: u.outpoint, value: u.value, state }, [own]);
      const tx = walletSk ? signWallet(b.tx, walletSk) : b.tx;
      const r = this.chain.submitDeposit('reclaim', tx);
      if (!r.ok) throw new Error(r.detail);
      txids.push(r.txid);
      value += u.value;
      if (b.tx.outputs.length === 2) pool = [{ outpoint: { txid: r.txid, index: 1 }, amount: b.tx.outputs[1]!.value, spk: b.tx.outputs[1]!.spk }, ...pool];
    }
    return { value, txids };
  }

  on(cb: (e: BackendEvent) => void): () => void {
    return this.chain.on((e) => cb(e.type === 'accepted' ? { type: 'accepted', txid: e.txid, ms: e.ms } : { type: 'dropped', txid: e.txid }));
  }
}

// ------------------------------------------------------------------ the game server

export interface ServerLink {
  token(): string | null;
  /** Send on this tab's game socket; false when it is not open. */
  send(m: ClientMsg): boolean;
}

export class ServerBackend implements ChainBackend {
  readonly kind = 'server' as const;
  readonly #link: ServerLink;
  readonly #network: string;
  #listeners = new Set<(e: BackendEvent) => void>();
  #acks = new Map<number, (a: Ack) => void>();
  #sent = new Set<string>();
  #id = 0;
  #daa: { at: number; daa: bigint } | null = null;

  constructor(network: string, link: ServerLink) {
    this.#network = network;
    this.#link = link;
  }

  #token(): string {
    const t = this.#link.token();
    if (!t) throw new Error('Sign in first.');
    return t;
  }

  async daa(): Promise<bigint> {
    if (!this.#daa || Date.now() - this.#daa.at > 60_000) {
      const p = await chainApi.params(this.#token());
      this.#daa = { at: Date.now(), daa: BigInt(p.daaScore) };
    }
    return this.#daa.daa + BigInt(Math.floor((Date.now() - this.#daa.at) / 100));
  }

  /** The expiry the server hands out for a new deposit (its node's DAA + 24 h). */
  async expiry(): Promise<bigint> {
    const p = await chainApi.params(this.#token());
    this.#daa = { at: Date.now(), daa: BigInt(p.daaScore) };
    return BigInt(p.expiryDaa);
  }

  async #devUtxos(owner: string): Promise<P2pkUtxo[]> {
    const t = this.#token();
    let u = (await devChainApi.utxos(t)).utxos;
    if (u.length === 0) {
      await devChainApi.faucet(t);
      u = (await devChainApi.utxos(t)).utxos;
    }
    const spk = p2pkScriptOf(xOnly(owner));
    return u.map((x) => ({ outpoint: { txid: x.txid, index: x.index }, amount: BigInt(x.amount), spk })).sort((a, b) => (b.amount > a.amount ? 1 : -1));
  }

  async fund(r: FundRequest): Promise<{ txid: string; coins: DepositCoin[] }> {
    const t = this.#token();
    const address = depositAddress(r.state, this.#network);
    let txid: string;
    let coins: DepositCoin[];
    if (r.walletSk) {
      // the stand-in wallet: build the funding (up to 3 coins), sign with its test key, broadcast on the dev node
      const b = fundingTx(r.state, r.amount, r.coins, pick(await this.#devUtxos(r.owner), r.amount + 30_000_000n), p2pkScriptOf(r.state.ownerPk));
      txid = (await devChainApi.submit(t, toWire(signWallet(b.tx, r.walletSk)))).txid;
      coins = [...b.coins!];
    } else {
      // a real wallet's ordinary send: one coin (multi-coin funding needs PSKT signing, settled on testnet-10)
      if (!r.account) throw new Error('Connect a wallet first.');
      txid = await payWithWallet(r.account, address, r.amount, t);
      coins = [{ outpoint: { txid, index: 0 }, value: r.amount, state: r.state }];
    }
    // the payment is out: registering must not lose it (three tries, then the caller keeps the key and retries later)
    let last: unknown = null;
    for (const wait of [0, 1_000, 3_000]) {
      if (wait) await new Promise((res) => setTimeout(res, wait));
      try {
        await this.register(r.state, txid);
        return { txid, coins };
      } catch (e) {
        last = e;
      }
    }
    throw new FundPaidError(txid, `Your payment was sent, but the game server did not record it yet (${last instanceof Error ? last.message : 'offline'}). It is saved in this browser and tried again by itself in a moment; nothing more is paid.`);
  }

  /** A deposit the wallet may have paid without giving us the txid: the server looks at its address (and records it when found). */
  async find(state: DepositState): Promise<{ txid: string; deposit: DepositWire } | null> {
    const f = await chainApi.find(this.#token(), { depositId: toHex(state.depositId), sessionPk: toHex(state.sessionKey), expiryDaa: state.expiryDaa.toString() });
    return f.found ? { txid: f.txid, deposit: f.deposit } : null;
  }

  /** Record a paid deposit with the game server (also the retry of one that did not register: idempotent per payment). */
  async register(state: DepositState, txid: string): Promise<DepositWire> {
    return chainApi.register(this.#token(), { txid, depositId: toHex(state.depositId), sessionPk: toHex(state.sessionKey), expiryDaa: state.expiryDaa.toString() });
  }

  send(kind: SendKind, tx: ChainTx, meta: { race?: number; seq?: number }): Ack | Promise<Ack> {
    if (kind === 'refund') {
      return chainApi.withdraw(this.#token(), toWire(tx)).then(
        (r) => (r.ok && r.txid ? { ok: true, txid: r.txid } : { ok: false, code: r.reason === 'node-down' ? 'node-down' : 'refused', detail: r.reason ?? 'refused' }),
        (e: unknown) => ({ ok: false, code: 'node-down', detail: e instanceof Error ? e.message : 'offline' }),
      );
    }
    const id = ++this.#id;
    const msg: ClientMsg = { t: 'chainTx', kind, id, tx: toWire(tx), ...(meta.race !== undefined ? { race: meta.race } : {}), ...(meta.seq !== undefined ? { seq: meta.seq } : {}) };
    if (!this.#link.send(msg)) return { ok: false, code: 'node-down', detail: 'The game server is not connected.' };
    return new Promise<Ack>((resolve) => {
      const timer = setTimeout(() => { this.#acks.delete(id); resolve({ ok: false, code: 'node-down', detail: 'No answer from the game server.' }); }, 8_000);
      this.#acks.set(id, (a) => { clearTimeout(timer); resolve(a); });
    });
  }

  serverMsg(m: ServerMsg): void {
    if (m.t === 'chainAck') {
      const wait = this.#acks.get(m.id);
      if (wait) {
        this.#acks.delete(m.id);
        if (m.ok && m.txid) this.#sent.add(m.txid);
        wait(m.ok && m.txid ? { ok: true, txid: m.txid } : { ok: false, code: m.reason === 'node-down' || m.reason === 'queue-full' ? 'node-down' : 'refused', detail: m.reason ?? 'refused' });
      } else if (!m.ok && m.txid) {
        // relayed, then refused or lost by the node: it never lands (the tab rebuilds from that coin's accepted coin)
        this.#emit({ type: 'dropped', txid: m.txid, ...(m.reason ? { detail: m.reason } : {}) });
      }
      return;
    }
    if (m.t === 'chainLanded') {
      this.#emit({ type: 'accepted', txid: m.txid, ms: m.ms });
      if (m.seq !== undefined) this.#emit({ type: 'landed-line', seq: m.seq, txid: m.txid, ms: m.ms });
      else if (m.emotes?.length && m.from) this.#emit({ type: 'landed-emotes', from: m.from, seqs: m.emotes, txid: m.txid, ms: m.ms });
    }
  }

  #emit(e: BackendEvent): void {
    for (const l of [...this.#listeners]) l(e);
  }

  async coins(state: DepositState, address: string): Promise<OpenCoin[]> {
    const d = (await this.list()).find((x) => x.address === address && (x.state === 'live' || x.state === 'pending'));
    return d ? openCoinsOf(d, state) : [];
  }

  /** Every deposit of this player the server knows (open ones first, the active one leading; the last closed ones). */
  async list(): Promise<DepositWire[]> {
    return (await chainApi.list(this.#token())).deposits;
  }

  /** The wallet's own coins (UTXO values) as our node sees them; null when unknown (too many, the server older). */
  async walletCoins(): Promise<bigint[] | null> {
    const w = await chainApi.wallet(this.#token());
    return w.more ? null : w.coins.map((c) => BigInt(c));
  }

  /** This tab plays with that deposit (the server's race gate, chat and emotes look at it). */
  async use(address: string): Promise<void> {
    await chainApi.use(this.#token(), address);
  }

  async elsewhere(_owner: string, mine: string | null): Promise<OtherDeposit[]> {
    return (await this.list()).filter((x) => x.address !== mine && (x.state === 'live' || x.state === 'pending') && !x.sponsored)
      .map((x) => ({ address: x.address, value: BigInt(x.valueSompi), expiryDaa: BigInt(x.expiryDaa) }));
  }

  async reclaim(_owner: string, address: string, walletSk: Uint8Array | null): Promise<{ value: bigint; txids: string[] }> {
    if (!walletSk) throw new Error('Get it back now needs PSKT signing in your wallet (testnet-10 settles it). Your deposit returns by itself after 24 h.');
    const t = this.#token();
    const r = await chainApi.ownerRefund(t, address);
    const txids: string[] = [];
    for (const rc of r.reclaims) {
      const signed = signWallet(fromWire(rc.tx), walletSk, rc.signInputs);
      txids.push((await devChainApi.submit(t, toWire(signed))).txid);
    }
    return { value: BigInt(r.totalSompi), txids };
  }

  async sponsored(sessionPk: string, depositId: string): Promise<DepositWire> {
    return chainApi.sponsored(this.#token(), { sessionPk, depositId });
  }

  on(cb: (e: BackendEvent) => void): () => void {
    this.#listeners.add(cb);
    return () => { this.#listeners.delete(cb); };
  }
}

// ------------------------------------------------------------------ helpers

/** A server deposit's open coins, for a tab that holds its key. */
export function openCoinsOf(d: DepositWire, state: DepositState): OpenCoin[] {
  return (d.coins ?? []).filter((c) => !c.closing).map((c) => {
    const [txid, index] = c.coin.split(':');
    return { coin: { outpoint: { txid: txid!, index: Number(index) }, value: BigInt(c.valueSompi), state }, slot: c.slot, accepted: true };
  });
}

function xOnly(address: string): Uint8Array {
  const k = xOnlyOfP2pkScript(scriptOfAddress(address));
  if (!k) throw new Error('Not a Schnorr address.');
  return k;
}

function fromHexS(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The wallet's coins, largest first, until they cover `need`. */
function pick(utxos: readonly P2pkUtxo[], need: bigint): P2pkUtxo[] {
  const out: P2pkUtxo[] = [];
  let sum = 0n;
  for (const u of [...utxos].sort((a, b) => (b.amount > a.amount ? 1 : -1))) {
    if (sum >= need) break;
    out.push(u);
    sum += u.amount;
  }
  if (sum < need) throw new Error('Not enough KAS in the wallet.');
  return out;
}
