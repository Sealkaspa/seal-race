/**
 * The Shop purchase transaction behind one small adapter, so the client's buy flow is
 * the same whether the builder is the fake (local development) or `@kasseal/txbuilder`'s `shopOpen` / `shopBuy` shapes with the
 * KasWare / Kaspire `signPskt` adapters (`packages/txbuilder/src/shapes/`).
 *
 *   open (first purchase)                       buy (later purchases)
 *   in0  Shop  S                                in0  Shop  S
 *   in1+ buyer P2PK                             in1  Locker K       (sig 0x81)
 *                                               in2+ buyer P2PK     (sig 0x81)
 *   out0 Shop'   same state, same value         out0 Shop'   same state, same value
 *   out1 Locker  genesis, LOCKER_KAS            out1 Locker' owned = newOwned
 *   out2 FUND    >= price                       out2 FUND    >= price
 *   out3 change                                 out3 change
 *   payload  KG 01 09 | code | priceKas | newOwned
 *
 * Re-point (§7.2): a `buy` signed with SIGHASH_ALL|ANYONECANPAY covers its own inputs, every output and the payload,
 * not the Shop input; when another buyer spent the Shop cell first, input 0 is swapped for the new cell and the same
 * signatures still hold: no second wallet window. An `open` cannot be re-pointed (its Locker id comes from the Shop
 * input, §7.4): the buyer approves once more.
 *
 * Wallet fallback (design note, not built): if a wallet cannot sign the covenant purchase
 * (PSKT with ANYONECANPAY), the route becomes `'payment'`: the wallet makes a plain payment to a shop contract address
 * (an ordinary send, every wallet can do it), and a keyless follow-up transaction that anyone may submit (the game
 * server, holding no key and no money) moves it into the Shop and the buyer's Locker; the covenants still enforce the
 * price and the fund payout. The client flow keeps its steps: `quote` → (route) → one wallet window → save → submit →
 * wait → claim. For `'payment'` the saved item is the payment's txid instead of a signed purchase, "submit" becomes
 * asking for the follow-up (`POST /play/shop/settle {txid}`), and there is nothing to re-point (the follow-up is built
 * at whatever Shop cell is current). `ShopTxAdapter.route` says which one a wallet gets.
 */
import { encodeShopReceipt } from './codec.ts';
import type { ChainTx, Outpoint, TxOutput } from './codec.ts';
import { toHex } from './crypto.ts';
import type { FakeChain, SubmitResult } from './fakeChain.ts';
import { askWallet, fakeWalletCoins } from './fakeRuntime.ts';
import { fmtKas, SOMPI_PER_KAS } from './money.ts';
import { codeOf, LOCKER_KAS, SHOP_KAS } from './shopRules.ts';
import type { Catalogue, Purchase } from './shopRules.ts';

/** About what a purchase pays miners (§6.3: 0.025–0.04 KAS) [I]. */
export const PURCHASE_FEE = 3_000_000n;
export const LOCKER_SOMPI = BigInt(LOCKER_KAS) * SOMPI_PER_KAS;

export interface LockerView {
  outpoint: Outpoint;
  /** The Locker's lineage id `K`. */
  covenant: string;
  owned: Uint8Array;
  /** The transaction that created it (its genesis: verify on chain). */
  genesis: string;
  value: bigint;
}

export interface PurchaseSpec {
  purchase: Purchase;
  priceKas: number;
  newOwned: Uint8Array;
  owner: string;
  ownerPk: string;
  locker: LockerView | null;
}

/** How a wallet buys: the covenant purchase it signs (PSKT), or the plain-payment fallback (§6.5, not built yet). */
export type PurchaseRoute = 'pskt' | 'payment';

/** The buy flow's adapter (methods may answer at once, as the fake does, or later, as the server route does). */
export interface ShopTxAdapter<T = ChainTx> {
  /** 'fake' in client-only development; 'txbuilder' with the game server's Shop. */
  readonly kind: string;
  /** The route this wallet gets (always the PSKT purchase). */
  route(): PurchaseRoute;
  fundAddress(): string;
  catalogue(): Catalogue | Promise<Catalogue>;
  shopCell(): Outpoint | Promise<Outpoint>;
  locker(ownerPk: string): LockerView | null | Promise<LockerView | null>;
  /** Build the purchase (unsigned) at the current Shop cell. */
  build(spec: PurchaseSpec): T | Promise<T>;
  /** One wallet window: the buyer signs every input but the Shop's with 0x81. */
  sign(tx: T, summary: { title: string; rows: [string, string][]; note: string }): Promise<T | null>;
  /** The same signed purchase at a new Shop cell, or null when it cannot be re-pointed (a first purchase). */
  repoint(tx: T, cell: Outpoint): T | null | Promise<T | null>;
  submit(tx: T): SubmitResult | Promise<SubmitResult>;
  status(txid: string): 'pending' | 'accepted' | 'dropped' | 'unknown' | Promise<'pending' | 'accepted' | 'dropped' | 'unknown'>;
  /** Close the Locker: its KAS back to the owner, the items given up on chain (SIGHASH_ALL). */
  buildClose(locker: LockerView, owner: string): T | Promise<T>;
}

const BUYER_SIG = `${'00'.repeat(64)}81`;

/** The local-development adapter: the fake chain plus the fake wallet's prompt. */
export function fakeShopAdapter(chain: FakeChain): ShopTxAdapter<ChainTx> {
  const shopOut = (): TxOutput => ({ address: chain.shopAddress, value: BigInt(SHOP_KAS) * SOMPI_PER_KAS, covenant: chain.shopCovenant });
  return {
    kind: 'fake',
    route: () => 'pskt',
    fundAddress: () => chain.fundAddress,
    catalogue: () => chain.catalogue,
    shopCell: () => chain.shopCell(),
    locker: (pk) => chain.lockerOf(pk),
    build(spec) {
      const cell = chain.shopCell();
      const price = BigInt(spec.priceKas) * SOMPI_PER_KAS;
      const extra = spec.locker ? 0n : LOCKER_SOMPI;
      const need = price + extra + PURCHASE_FEE;
      const coins = fakeWalletCoins(chain, spec.owner);
      const picked: typeof coins = [];
      let sum = 0n;
      for (const c of coins) { if (sum >= need) break; picked.push(c); sum += c.value; }
      if (sum < need) throw new Error(`Your wallet needs ${fmtKas(need)} KAS for this.`);
      const lockerOut: TxOutput = spec.locker
        ? { address: chain.lockerAddress(spec.ownerPk), value: spec.locker.value, covenant: spec.locker.covenant }
        : { address: chain.lockerAddress(spec.ownerPk), value: LOCKER_SOMPI, covenant: chain.lockerCovenantFor(cell) };
      const outputs: TxOutput[] = [shopOut(), lockerOut, { address: chain.fundAddress, value: price }];
      if (sum > need) outputs.push({ address: spec.owner, value: sum - need });
      const inputs = [{ outpoint: cell }, ...(spec.locker ? [{ outpoint: spec.locker.outpoint }] : []), ...picked.map((c) => ({ outpoint: c.outpoint }))];
      return { kind: spec.locker ? 'shopBuy' : 'shopOpen', inputs, outputs, payload: toHex(encodeShopReceipt(codeOf(spec.purchase), spec.priceKas, spec.newOwned)) };
    },
    async sign(tx, s) {
      const ok = await askWallet({ title: s.title, rows: s.rows, note: s.note, approve: 'Approve' });
      if (!ok) return null;
      return { ...tx, inputs: tx.inputs.map((i, n) => (n === 0 ? i : { ...i, sig: BUYER_SIG })) };
    },
    repoint(tx, cell) {
      if (tx.kind !== 'shopBuy') return null;
      return { ...tx, inputs: [{ outpoint: cell }, ...tx.inputs.slice(1)] };
    },
    submit: (tx) => chain.submit(tx),
    status: (txid) => chain.txState(txid),
    buildClose(locker, owner) {
      return { kind: 'lockerClose', inputs: [{ outpoint: locker.outpoint, sig: `${'00'.repeat(64)}01` }], outputs: [{ address: owner, value: locker.value - 1_000_000n }], payload: '' };
    },
  };
}
