/**
 * A fake Kaspa for local development (nothing on chain): it takes the transactions the
 * client builds, checks them against the rules of the contracts as docs/CONTRACTS.md states them, and reports each one
 * accepted after a delay, as a node would. Nothing here touches a network, a wallet or a real key.
 *
 * - **Coins:** a UTXO set; a transaction may spend a pending coin (a child lands right after its parent, ~1.1 s apart,
 *   the node's no-parent-in-mempool rule); double spends are refused.
 * - **RaceDeposit**: the tab's real transactions from the shared library (`submitDeposit`), checked
 *   with the library's `checkDepositSpend` (the contract's rules and the game's: counts, payees, caps, the floor, lock
 *   time, the entry named by the sigscript, the minimum fee) and their signatures verified (BIP-340 over the v1
 *   signature hash): the session key on `record` / `withdraw`, the wallet's on its own P2PK inputs. A deposit is up to
 *   3 coins at one address; each coin is its own chain (a child lands ~1.1 s after its parent).
 * - **Shop + Locker**: `open` creates a Locker of `LOCKER_KAS`, `buy` grows it; the
 *   Shop output is the same, the fund output pays at least the contract's price, the payload is the exact receipt. A
 *   purchase whose Shop input was spent first is refused with the new Shop cell (the re-point case, §7.2).
 * - **Knobs** (for the screenshots and the tests): node `slow` / `down`, drop the next N records, lose the next N
 *   Shop races to another buyer, move the DAA score (expiry).
 * - **Wallet stand-in:** a faucet gives the signed-in address test coins inside this fake only.
 *
 * State persists in localStorage (a reload resumes a deposit and a saved purchase, as it will on testnet).
 */
import { decodeAddress, encodeAddress } from '../../../../packages/txbuilder/src/wallet/address.ts';
import { addressOfScriptOn, checkDepositSpend, DepositRefused, txidOf as libTxid, verifyInput, xOnlyOfP2pkScript } from '@kasseal/seal-race-net/chain';
import type { ChainTx as LibTx, DepositState, DepositTxKind } from '@kasseal/seal-race-net/chain';
import { decodeShopReceipt, depositAddress, outpointKey, p2pkAddress, txidOf } from './codec.ts';
import type { ChainTx, DepositParams, Outpoint, TxKind, TxOutput } from './codec.ts';
import { blake2b, fromHex, toHex } from './crypto.ts';
import { SOMPI_PER_KAS } from './money.ts';
import { codeOf, contractPrice, defaultCatalogue, emptyOwned, LOCKER_KAS, ownedAfter, SHOP_KAS } from './shopRules.ts';
import type { Catalogue, Purchase } from './shopRules.ts';

export type NodeMode = 'normal' | 'slow' | 'down';
export type ChainEvent =
  | { type: 'accepted'; txid: string; kind: TxKind; ms: number }
  | { type: 'dropped'; txid: string; kind: TxKind };
export type SubmitCode = 'node-down' | 'spent' | 'missing-input' | 'refused' | 'shop-moved';
export type SubmitResult = { ok: true; txid: string } | { ok: false; code: SubmitCode; detail: string; shopCell?: Outpoint };

interface LockerState { ownerPk: string; owned: string; genesis: string }
interface Utxo { outpoint: Outpoint; out: TxOutput; accepted: boolean; locker?: LockerState }
interface TxRec { txid: string; tx: ChainTx; state: 'pending' | 'accepted' | 'dropped'; submittedAt: number; acceptAt: number; drop: boolean; ms?: number }

export interface FakeChainOptions {
  /** Address prefix: 'kaspatest' (testnet-10) or 'kaspa'. */
  prefix: string;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => void;
  random?: () => number;
  save?: (json: string) => void;
  load?: () => string | null;
}

const KAS = SOMPI_PER_KAS;
const DAA_PER_MS = 0.01;
const LOCKER_SOMPI = BigInt(LOCKER_KAS) * KAS;
const SHOP_SOMPI = BigInt(SHOP_KAS) * KAS;
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const addressKey = (address: string): string => {
  try { return toHex(decodeAddress(address).payload); } catch { return ''; }
};

/** The mainnet Kaspa dollar funding address. */
export const FUND_ADDRESS_MAINNET = 'kaspa:qpy0rvs9mkfa66vnhre4dwsc4c0nu8jhvk0jlfzvq7x8pejjezpujpyrwecl6';

export class FakeChain {
  mode: NodeMode = 'normal';
  /** The next N records are dropped by the network (never accepted). */
  dropNext = 0;
  /** The next N Shop purchases lose the race for the Shop cell to another buyer. */
  contention = 0;
  readonly prefix: string;
  readonly shopAddress: string;
  readonly fundAddress: string;
  readonly shopCovenant: string;
  catalogue: Catalogue;
  private utxos = new Map<string, Utxo>();
  private txs = new Map<string, TxRec>();
  private spentBy = new Map<string, string>();
  private deposits = new Map<string, DepositParams>();
  private shopKey = '';
  private daaOffset = 0;
  private t0: number;
  private listeners = new Set<(e: ChainEvent) => void>();
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => void;
  private readonly random: () => number;
  private readonly saveFn: ((json: string) => void) | undefined;

  constructor(o: FakeChainOptions) {
    this.prefix = o.prefix;
    this.now = o.now ?? (() => Date.now());
    this.schedule = o.schedule ?? ((fn, ms) => { setTimeout(fn, ms); });
    this.random = o.random ?? Math.random;
    this.saveFn = o.save;
    this.t0 = this.now();
    this.shopAddress = encodeAddress(o.prefix, 8, blake2b(utf8('fake-shop')));
    this.fundAddress = o.prefix === 'kaspa' ? FUND_ADDRESS_MAINNET : p2pkAddress(blake2b(utf8('fake-test-payout')), o.prefix);
    this.shopCovenant = toHex(blake2b(utf8('fake-shop-lineage'))).slice(0, 32);
    this.catalogue = defaultCatalogue();
    const loaded = o.load?.();
    if (!loaded || !this.restore(loaded)) this.genesis();
  }

  // ------------------------------------------------------------------ clock, events

  daaScore(): number {
    return Math.floor(90_000_000 + (this.now() - this.t0) * DAA_PER_MS + this.daaOffset);
  }

  /** Move the DAA score on (a test: a deposit's expiry). */
  advanceDaa(n: number): void {
    this.daaOffset += n;
    this.persist();
  }

  on(cb: (e: ChainEvent) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  private emit(e: ChainEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  // ------------------------------------------------------------------ reads

  /** Unspent coins at an address (pending ones too: they can be spent). */
  utxosOf(address: string): { outpoint: Outpoint; value: bigint; accepted: boolean }[] {
    return [...this.utxos.values()].filter((u) => u.out.address === address && !this.spentBy.has(outpointKey(u.outpoint)))
      .map((u) => ({ outpoint: u.outpoint, value: u.out.value, accepted: u.accepted }));
  }

  balance(address: string): bigint {
    return this.utxosOf(address).reduce((a, u) => a + u.value, 0n);
  }

  /** The newest unspent coin at a deposit address. */
  coinAt(address: string): { outpoint: Outpoint; value: bigint; accepted: boolean } | null {
    return this.utxosOf(address).at(-1) ?? null;
  }

  txState(txid: string): 'pending' | 'accepted' | 'dropped' | 'unknown' {
    return this.txs.get(txid)?.state ?? 'unknown';
  }

  /** The server's deposit registry: `POST /play/deposit` registers, `GET /play/deposit` lists an owner's. */
  registerDeposit(p: DepositParams): string {
    const address = depositAddress(p, this.prefix);
    this.deposits.set(address, p);
    this.persist();
    return address;
  }

  depositsOf(ownerPk: string): { address: string; params: DepositParams; value: bigint }[] {
    return [...this.deposits.entries()].filter(([, p]) => p.ownerPk === ownerPk)
      .map(([address, params]) => ({ address, params, value: this.balance(address) }))
      .filter((d) => d.value > 0n);
  }

  /** The newest Shop cell (GET /play/shop/cell). */
  shopCell(): Outpoint {
    return this.utxos.get(this.shopKey)!.outpoint;
  }

  /** A player's Locker, if they have one. */
  lockerOf(ownerPk: string): { outpoint: Outpoint; covenant: string; owned: Uint8Array; genesis: string; value: bigint } | null {
    for (const u of this.utxos.values()) {
      if (u.locker?.ownerPk === ownerPk && !this.spentBy.has(outpointKey(u.outpoint))) {
        return { outpoint: u.outpoint, covenant: u.out.covenant!, owned: fromHex(u.locker.owned), genesis: u.locker.genesis, value: u.out.value };
      }
    }
    return null;
  }

  /** The Locker address of an owner (the real one is the Locker template's P2SH with its state). */
  lockerAddress(ownerPk: string): string {
    return encodeAddress(this.prefix, 8, blake2b(utf8(`fake-locker|${ownerPk}`)));
  }

  // ------------------------------------------------------------------ wallet stand-in

  /** Test coins for an address, inside this fake only. */
  faucet(address: string, sompi: bigint): void {
    const txid = toHex(blake2b(utf8(`faucet|${address}|${this.now()}|${this.random()}`)));
    this.addUtxo({ txid, index: 0 }, { address, value: sompi }, true);
    this.persist();
  }

  // ------------------------------------------------------------------ submit

  /** A RaceDeposit transaction of the shared library (deposit funding, record, withdraw, reclaim, refundExpired). */
  submitDeposit(kind: DepositTxKind, lib: LibTx): SubmitResult {
    const net = this.prefix === 'kaspa' ? 'mainnet' : 'testnet-10';
    const outputs: TxOutput[] = lib.outputs.map((o) => ({ address: addressOfScriptOn(o.spk, net) ?? `script:${toHex(o.spk)}`, value: o.value }));
    const legacy: ChainTx = { kind, inputs: lib.inputs.map((i) => ({ outpoint: i.outpoint })), outputs, payload: toHex(lib.payload) };
    return this.submit(legacy, { kind, tx: lib });
  }

  /** The newest coin of a chain of records starting at `o` (by outpoint, never by address), or null once it left. */
  follow(o: Outpoint): { outpoint: Outpoint; value: bigint; accepted: boolean } | null {
    let k = outpointKey(o);
    for (let i = 0; i < 10_000; i++) {
      const u = this.utxos.get(k);
      if (!u) return null;
      const by = this.spentBy.get(k);
      if (!by) return { outpoint: u.outpoint, value: u.out.value, accepted: u.accepted };
      const t = this.txs.get(by);
      if (!t || t.tx.kind !== 'record') return null;
      k = outpointKey({ txid: by, index: 0 });
    }
    return null;
  }

  submit(tx: ChainTx, lib?: { kind: DepositTxKind; tx: LibTx }): SubmitResult {
    if (this.mode === 'down') return { ok: false, code: 'node-down', detail: 'The node is not taking transactions.' };
    const txid = lib ? libTxid(lib.tx) : txidOf(tx);
    const known = this.txs.get(txid);
    if (known && known.state !== 'dropped') return { ok: true, txid };
    if ((tx.kind === 'shopOpen' || tx.kind === 'shopBuy') && this.contention > 0) {
      this.contention--;
      this.otherBuyer();
    }
    const ins: Utxo[] = [];
    for (const i of tx.inputs) {
      const k = outpointKey(i.outpoint);
      const u = this.utxos.get(k);
      if (!u) {
        if (tx.inputs.indexOf(i) === 0 && (tx.kind === 'shopOpen' || tx.kind === 'shopBuy')) return { ok: false, code: 'shop-moved', detail: 'The Shop cell was spent by another purchase.', shopCell: this.shopCell() };
        return { ok: false, code: 'missing-input', detail: `No coin at ${k}.` };
      }
      if (this.spentBy.has(k)) {
        if (u.out.covenant === this.shopCovenant) return { ok: false, code: 'shop-moved', detail: 'The Shop cell was spent by another purchase.', shopCell: this.shopCell() };
        return { ok: false, code: 'spent', detail: `${k} is already spent.` };
      }
      ins.push(u);
    }
    const inSum = ins.reduce((a, u) => a + u.out.value, 0n);
    const outSum = tx.outputs.reduce((a, o) => a + o.value, 0n);
    if (outSum > inSum) return this.refuse('Outputs exceed inputs.');
    const problem = lib ? this.depositRules(lib.kind, lib.tx, ins) : this.rules(tx, ins, inSum - outSum);
    if (problem) return this.refuse(problem);

    // accepted into the mempool
    const now = this.now();
    let acceptAt = now + this.latency();
    for (const u of ins) {
      const parent = this.txs.get(u.outpoint.txid);
      if (parent?.state === 'pending') acceptAt = Math.max(acceptAt, parent.acceptAt + 1_000 + Math.floor(this.random() * 300));
    }
    const drop = tx.kind === 'record' && this.dropNext > 0;
    if (drop) this.dropNext--;
    const rec: TxRec = { txid, tx, state: 'pending', submittedAt: now, acceptAt, drop };
    this.txs.set(txid, rec);
    for (const u of ins) this.spentBy.set(outpointKey(u.outpoint), txid);
    tx.outputs.forEach((o, index) => this.addUtxo({ txid, index }, o, false, this.lockerStateOf(tx, index, txid)));
    if (tx.kind === 'shopOpen' || tx.kind === 'shopBuy') this.shopKey = outpointKey({ txid, index: 0 });
    this.trim();
    this.persist();
    this.schedule(() => this.settle(txid), acceptAt - now);
    return { ok: true, txid };
  }

  private refuse(detail: string): SubmitResult {
    return { ok: false, code: 'refused', detail };
  }

  private latency(): number {
    return this.mode === 'slow' ? 4_000 + Math.floor(this.random() * 5_000) : 800 + Math.floor(this.random() * 700);
  }

  private settle(txid: string): void {
    const rec = this.txs.get(txid);
    if (!rec || rec.state !== 'pending') return;
    // a parent still pending (slow node): wait for it
    for (const i of rec.tx.inputs) {
      const p = this.txs.get(i.outpoint.txid);
      if (p?.state === 'pending') { this.schedule(() => this.settle(txid), 300); return; }
    }
    if (rec.drop) { this.dropTx(txid); return; }
    rec.state = 'accepted';
    rec.ms = this.now() - rec.submittedAt;
    rec.tx.outputs.forEach((_, index) => { const u = this.utxos.get(outpointKey({ txid, index })); if (u) u.accepted = true; });
    this.persist();
    this.emit({ type: 'accepted', txid, kind: rec.tx.kind, ms: rec.ms });
  }

  /** The network dropped `txid`: it and everything spending its outputs never land. */
  private dropTx(txid: string): void {
    const rec = this.txs.get(txid);
    if (!rec || rec.state === 'dropped') return;
    rec.state = 'dropped';
    for (const i of rec.tx.inputs) this.spentBy.delete(outpointKey(i.outpoint));
    const children: string[] = [];
    rec.tx.outputs.forEach((_, index) => {
      const k = outpointKey({ txid, index });
      const child = this.spentBy.get(k);
      this.utxos.delete(k);
      if (child) children.push(child);
    });
    this.persist();
    this.emit({ type: 'dropped', txid, kind: rec.tx.kind });
    for (const c of children) this.dropTx(c);
  }

  private addUtxo(outpoint: Outpoint, out: TxOutput, accepted: boolean, locker?: LockerState): void {
    this.utxos.set(outpointKey(outpoint), { outpoint, out, accepted, ...(locker ? { locker } : {}) });
  }

  // ------------------------------------------------------------------ the contracts' rules

  private rules(tx: ChainTx, ins: Utxo[], fee: bigint): string | null {
    const d0 = this.deposits.get(ins[0]?.out.address ?? '');
    switch (tx.kind) {
      case 'pay':
        return ins.every((u) => !u.out.covenant && !this.deposits.has(u.out.address)) ? null : 'A wallet payment spends wallet coins only.';
      case 'shopOpen':
      case 'shopBuy':
        return this.shopRules(tx, ins);
      case 'lockerClose': {
        const l = ins[0]?.locker;
        if (!l || ins.length < 1) return 'Close spends a Locker.';
        if (tx.outputs[0]?.address !== p2pkAddress(fromHex(l.ownerPk), this.prefix)) return 'Close pays the owner.';
        return tx.outputs.some((o) => o.covenant) ? 'Close leaves no Locker.' : null;
      }
      default:
        return 'Unknown transaction.';
    }
  }

  /** The library's check of a RaceDeposit transaction, plus its signatures (as the contract and the node would). */
  private depositRules(kind: DepositTxKind, tx: LibTx, ins: Utxo[]): string | null {
    for (const [k, i] of tx.inputs.entries()) {
      const u = ins[k]!;
      if (u.out.value !== i.amount) return `Input ${k}: the amount is not the coin's.`;
      if (addressOfScriptOn(i.spk, this.prefix === 'kaspa' ? 'mainnet' : 'testnet-10') !== u.out.address) return `Input ${k}: the script is not the coin's.`;
    }
    const d0 = this.deposits.get(ins[0]?.out.address ?? '');
    const state: DepositState | undefined = d0 ? { sessionKey: fromHex(d0.sessionPk), ownerPk: fromHex(d0.ownerPk), depositId: fromHex(d0.nonce), expiryDaa: BigInt(d0.expiryDaa) } : undefined;
    if (kind !== 'deposit' && !state) return 'Input 0 is not a RaceDeposit coin.';
    if (kind === 'deposit' && ins.some((u) => u.out.covenant || this.deposits.has(u.out.address))) return 'A deposit is paid from wallet coins.';
    try {
      checkDepositSpend(kind, tx, state ? { outpoint: tx.inputs[0]!.outpoint, value: ins[0]!.out.value, state } : undefined);
    } catch (e) {
      if (e instanceof DepositRefused) return e.message;
      throw e;
    }
    if (kind === 'refundExpired' && this.daaScore() < Number(state!.expiryDaa)) return 'Not expired yet.';
    if ((kind === 'record' || kind === 'withdraw') && !verifyInput(tx, 0, state!.sessionKey)) return 'Bad session signature.';
    // wallet inputs: P2PK coins signed by their key
    for (const [k, i] of tx.inputs.entries()) {
      if (kind !== 'deposit' && k === 0) continue;
      const pk = xOnlyOfP2pkScript(i.spk);
      if (!pk || !verifyInput(tx, k, pk)) return `Input ${k}: not signed by its wallet.`;
    }
    return null;
  }

  private shopRules(tx: ChainTx, ins: Utxo[]): string | null {
    const shop = ins[0];
    if (!shop || shop.out.covenant !== this.shopCovenant) return 'Input 0 is the Shop.';
    const o = tx.outputs;
    if (o[0]?.address !== shop.out.address || o[0].value !== shop.out.value || o[0].covenant !== this.shopCovenant) return 'The Shop comes back unchanged.';
    const r = decodeShopReceipt(fromHex(tx.payload));
    if (!r) return 'The payload is the receipt.';
    const purchase: Purchase = r.code & 0x8000 ? { kind: 1, index: r.code & 0x7fff } : { kind: 0, index: r.code };
    let owned = emptyOwned();
    let ownerPk: string;
    if (tx.kind === 'shopBuy') {
      const locker = ins[1];
      if (!locker?.locker) return 'Input 1 is the Locker.';
      if (!tx.inputs.slice(1).every((i) => i.sig?.endsWith('81'))) return 'The buyer signs with SIGHASH_ALL|ANYONECANPAY.';
      owned = fromHex(locker.locker.owned);
      ownerPk = locker.locker.ownerPk;
      if (!o[1] || o[1].covenant !== locker.out.covenant || o[1].value < locker.out.value) return "The Locker comes back, the buyer's.";
    } else {
      if (ins.some((u) => u.locker)) return 'A first purchase has no Locker input.';
      const payer = ins.slice(1).find((u) => !u.out.covenant);
      if (!payer) return 'The buyer pays.';
      ownerPk = addressKey(payer.out.address);
      if (this.lockerOf(ownerPk)) return 'This address already has a Locker.';
      if (o[1]?.value !== LOCKER_SOMPI) return 'A new Locker holds exactly LOCKER_KAS.';
    }
    const price = contractPrice(purchase, owned, this.catalogue);
    if (price === null) return 'Nothing to buy.';
    if (codeOf(purchase) !== r.code || r.priceKas !== price) return 'The receipt does not match the price.';
    if (toHex(ownedAfter(purchase, owned, this.catalogue)) !== toHex(r.newOwned)) return 'newOwned is wrong.';
    if (o[2]?.address !== this.fundAddress || o[2].value < BigInt(price) * KAS || o[2].covenant) return 'The fund output pays the price.';
    if (o.slice(3).some((x) => x.covenant)) return 'No other covenant output.';
    if (!ownerPk) return 'No owner.';
    return null;
  }

  private lockerStateOf(tx: ChainTx, index: number, txid: string): LockerState | undefined {
    if (index !== 1 || (tx.kind !== 'shopOpen' && tx.kind !== 'shopBuy')) return undefined;
    const r = decodeShopReceipt(fromHex(tx.payload));
    if (!r) return undefined;
    if (tx.kind === 'shopBuy') {
      const prev = this.utxos.get(outpointKey(tx.inputs[1]!.outpoint))?.locker;
      return prev ? { ...prev, owned: toHex(r.newOwned) } : undefined;
    }
    const payer = tx.inputs.slice(1).map((i) => this.utxos.get(outpointKey(i.outpoint))).find((u) => u && !u.out.covenant);
    return { ownerPk: payer ? addressKey(payer.out.address) : '', owned: toHex(r.newOwned), genesis: txid };
  }

  /** The Locker lineage id `K` of a first purchase: recomputed from the Shop input's outpoint (KIP-20). */
  lockerCovenantFor(shopInput: Outpoint): string {
    return toHex(blake2b(utf8(`K|${outpointKey(shopInput)}`))).slice(0, 32);
  }

  /** Another buyer's purchase lands first on the current Shop cell (the contention knob). */
  private otherBuyer(): void {
    const shop = this.utxos.get(this.shopKey)!;
    const txid = toHex(blake2b(utf8(`other-buyer|${this.shopKey}|${this.now()}`)));
    const now = this.now();
    const tx: ChainTx = { kind: 'pay', inputs: [{ outpoint: shop.outpoint }], outputs: [{ ...shop.out }], payload: '' };
    this.txs.set(txid, { txid, tx, state: 'pending', submittedAt: now, acceptAt: now + 900, drop: false });
    this.spentBy.set(this.shopKey, txid);
    this.addUtxo({ txid, index: 0 }, { ...shop.out }, false);
    this.shopKey = outpointKey({ txid, index: 0 });
    this.schedule(() => this.settle(txid), 900);
  }

  // ------------------------------------------------------------------ genesis, persistence

  private genesis(): void {
    const txid = toHex(blake2b(utf8('fake-shop-genesis')));
    this.addUtxo({ txid, index: 0 }, { address: this.shopAddress, value: SHOP_SOMPI, covenant: this.shopCovenant }, true);
    this.shopKey = outpointKey({ txid, index: 0 });
  }

  private trim(): void {
    if (this.txs.size <= 600) return;
    for (const [id, r] of this.txs) {
      if (this.txs.size <= 500) break;
      if (r.state !== 'pending') this.txs.delete(id);
    }
  }

  private persist(): void {
    if (!this.saveFn) return;
    const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v);
    this.saveFn(JSON.stringify({
      v: 1, t0: this.t0, daaOffset: this.daaOffset, shopKey: this.shopKey, catalogue: this.catalogue,
      utxos: [...this.utxos.values()], txs: [...this.txs.values()], spentBy: [...this.spentBy], deposits: [...this.deposits],
    }, big));
  }

  private restore(json: string): boolean {
    try {
      const unbig = (_k: string, v: unknown) => (typeof v === 'string' && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);
      const s = JSON.parse(json, unbig) as {
        v: number; t0: number; daaOffset: number; shopKey: string; catalogue: Catalogue;
        utxos: Utxo[]; txs: TxRec[]; spentBy: [string, string][]; deposits: [string, DepositParams][];
      };
      if (s.v !== 1 || !s.shopKey) return false;
      this.t0 = s.t0;
      this.daaOffset = s.daaOffset;
      this.shopKey = s.shopKey;
      this.catalogue = s.catalogue;
      for (const u of s.utxos) this.utxos.set(outpointKey(u.outpoint), u);
      for (const t of s.txs) this.txs.set(t.txid, t);
      this.spentBy = new Map(s.spentBy);
      this.deposits = new Map(s.deposits);
      if (!this.utxos.has(this.shopKey)) return false;
      // what was in flight when the page closed lands shortly after it opens again
      for (const t of this.txs.values()) if (t.state === 'pending') { t.submittedAt = this.now(); this.schedule(() => this.settle(t.txid), 1_000); }
      return true;
    } catch {
      return false;
    }
  }
}
