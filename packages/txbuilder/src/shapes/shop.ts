/**
 * The Seal Race shop's transactions (packages/contracts/shop/v1). Testnet-10
 * first. The builder never holds a key: every result lists the slots to sign (`inputsToSign`), and the caller signs
 * with `signWithKeys` (tests) or the wallet (once wallets support SIGHASH_ALL|ANYONECANPAY).
 *
 *   buildShopOpen          first purchase: Shop (open) + the buyer's KAS -> Shop', new Locker (genesis by the Shop
 *                          input), the fund, change. Signed SIGHASH_ALL (K derives from the Shop outpoint, so an open
 * can never be re-pointed: a lost race means one more approval).
 *   buildShopBuy           later purchase: Shop (buy) + Locker (buy) + the buyer's KAS -> Shop', Locker', the
 *                          fund, change. The Locker and the KAS are signed SIGHASH_ALL|ANYONECANPAY (0x81) by default.
 *   repointShopPurchase    a signed buy moved onto a newer Shop cell of the same catalogue, no new signature.
 *   buildSetCatalogue      the admin's menu change (version + 1, KG 01 0C record); fee from the admin's KAS.
 *   buildShopRetire        the admin ends the Shop: its KAS to the fund, fee inside RETIRE_FEE_CAP.
 *   buildLockerClose       the owner ends their Locker: its KAS back to the owner, fee inside CLOSE_FEE_CAP.
 *
 * Every build ends with `checkShopTx`, which re-derives the programs' rules from the assembled transaction alone.
 */

import { bytesEqual, concat, fromHex, toHex } from '@kasseal/codec';
import { assemble, plainTx, p2pkScript, type AssembledTx, type FundingUtxo, type InputPlan, type OutputPlan, type TxPlan } from '../assemble.ts';
import { changeTo, kasInput } from '../cells.ts';
import { FEERATE_SOMPI_PER_GRAM } from '../mass.ts';
import { P2PK_PLACEHOLDER_SIGSCRIPT, ZERO_SIG65, pushInt, pushMinimal } from '../sigscript.ts';
import {
  BUDGETS_SHOP, LOCKER_SUFFIX_HEX, LOCKER_TAGS, SHOP_CLOSE_FEE_CAP, SHOP_LOCKER_KAS, SHOP_MAX_OUTPUTS, SHOP_PREFIX, SHOP_RETIRE_FEE_CAP, SHOP_SOMPI_PER_KAS, SHOP_TAGS,
  decodeShopReceipt, encodeCatalogueRecord, encodeShopReceipt, lockerProgram, lockerScript, lockerStateProblem, shopCatalogueStateProblem, shopFundScript, shopProgram,
  shopQuote, shopScript, type LockerCell, type LockerState, type ShopCatalogue, type ShopCell, type ShopQuote,
} from '../shop.ts';

/** The x-only key of a Schnorr P2PK script (`20 <pk> ac`), or undefined (ECDSA, P2SH or anything else). */
function xOnlyOfP2pkScript(spk: Uint8Array): Uint8Array | undefined {
  if (spk.length !== 34 || spk[0] !== 0x20 || spk[33] !== 0xac) return undefined;
  return spk.slice(1, 33);
}

/** A shop transaction the builder will not make: `rule` names the rule. */
export class ShopRefused extends Error {
  readonly rule: string;
  constructor(rule: string, detail: string) {
    super(`shop: ${rule}: ${detail}`);
    this.name = 'ShopRefused';
    this.rule = rule;
  }
}

function refuse(rule: string, detail: string): never {
  throw new ShopRefused(rule, detail);
}

export type ShopTxKind = 'open' | 'buy' | 'setCatalogue' | 'retire' | 'close';

export interface ShopFeeOptions {
  /** Sompi per gram (default the node's floor, 100). */
  readonly feerate?: bigint;
}

export interface ShopBuilt {
  readonly kind: ShopTxKind;
  readonly built: AssembledTx;
  readonly fee: bigint;
  /** The purchase (open, buy). */
  readonly quote: ShopQuote | undefined;
  /** The Shop cell the transaction creates (open, buy, setCatalogue): output 0. */
  readonly shop: ShopCell | undefined;
  /** The Locker cell the transaction creates (open, buy): output 1. */
  readonly locker: LockerCell | undefined;
}

/* sigscripts: `args || 04 tag || push(program)` (the covenant declarations' auth entries) ------------------------------ */

const tagged = (tag: string, program: Uint8Array): Uint8Array => concat(Uint8Array.of(0x04), fromHex(tag), pushMinimal(program));

export function shopBuySigScript(shop: ShopCell, kind: 0 | 1, index: number, newOwned: Uint8Array): Uint8Array {
  return concat(pushInt(BigInt(kind)), pushInt(BigInt(index)), pushMinimal(newOwned), tagged(SHOP_TAGS.buy, shopProgram(shop.network, shop.catalogue)));
}

export function shopOpenSigScript(shop: ShopCell, kind: 0 | 1, index: number, newOwned: Uint8Array, ownerPk: Uint8Array, payerIdx: number): Uint8Array {
  return concat(
    pushInt(BigInt(kind)), pushInt(BigInt(index)), pushMinimal(newOwned), pushMinimal(ownerPk), pushInt(BigInt(payerIdx)), pushMinimal(SHOP_PREFIX), pushMinimal(fromHex(LOCKER_SUFFIX_HEX)),
    tagged(SHOP_TAGS.open, shopProgram(shop.network, shop.catalogue)),
  );
}

/** The admin's slot is at offset 124 (after adminPk, prices and bundles). */
export function shopSetCatalogueSigScript(shop: ShopCell, next: ShopCatalogue): { readonly sigscript: Uint8Array; readonly offset: number } {
  const head = concat(pushMinimal(next.adminPk), pushMinimal(next.prices), pushMinimal(next.bundles));
  return { sigscript: concat(head, pushMinimal(ZERO_SIG65), tagged(SHOP_TAGS.setCatalogue, shopProgram(shop.network, shop.catalogue))), offset: head.length + 1 };
}

export function shopRetireSigScript(shop: ShopCell): Uint8Array {
  return concat(pushMinimal(ZERO_SIG65), tagged(SHOP_TAGS.retire, shopProgram(shop.network, shop.catalogue)));
}

/** The owner's slot is at offset 34 (after newOwned). */
export function lockerBuySigScript(locker: LockerCell, newOwned: Uint8Array): { readonly sigscript: Uint8Array; readonly offset: number } {
  const head = pushMinimal(newOwned);
  return { sigscript: concat(head, pushMinimal(ZERO_SIG65), tagged(LOCKER_TAGS.buy, lockerProgram(locker.state))), offset: head.length + 1 };
}

export function lockerCloseSigScript(locker: LockerCell): Uint8Array {
  return concat(pushMinimal(ZERO_SIG65), tagged(LOCKER_TAGS.close, lockerProgram(locker.state)));
}

/* inputs and outputs ------------------------------------------------------------------------------------------------- */

function requireShop(shop: ShopCell): void {
  const p = shopCatalogueStateProblem(shop.catalogue);
  if (p !== undefined) refuse('shop', p);
  if (!/^[0-9a-f]{64}$/.test(shop.covenantId)) refuse('shop', 'the Shop has no lineage id');
  if (shop.value < SHOP_LOCKER_KAS) refuse('shop', 'the Shop cell holds less than a Locker');
}

function requireLocker(locker: LockerCell, shop: ShopCell | undefined): void {
  const p = lockerStateProblem(locker.state);
  if (p !== undefined) refuse('locker', p);
  if (!/^[0-9a-f]{64}$/.test(locker.covenantId)) refuse('locker', 'the Locker has no lineage id');
  if (shop !== undefined && toHex(locker.state.shopId) !== shop.covenantId) refuse('locker', 'the Locker belongs to another Shop lineage');
}

function shopInput(shop: ShopCell, label: string, budget: number, sigscript: Uint8Array, admin: number | undefined): InputPlan {
  return {
    label, outpoint: shop.outpoint, amount: shop.value, spk: shopScript(shop.network, shop.catalogue), daaScore: shop.daaScore, covenantId: shop.covenantId, budget, sigscript,
    signature: admin === undefined ? undefined : { kind: 'shop-admin', offset: admin, signer: toHex(shop.catalogue.adminPk), sighashType: 1 }, cellKind: 'shop',
  };
}

function lockerInput(locker: LockerCell, label: string, sigscript: Uint8Array, offset: number, sighashType: 1 | 0x81): InputPlan {
  return {
    label, outpoint: locker.outpoint, amount: locker.value, spk: lockerScript(locker.state), daaScore: locker.daaScore, covenantId: locker.covenantId, budget: BUDGETS_SHOP.locker, sigscript,
    signature: { kind: 'locker-owner', offset, signer: toHex(locker.state.ownerPk), sighashType }, cellKind: 'locker',
  };
}

/** A buyer's P2PK coin signed with `sighashType`. */
function buyerInput(u: FundingUtxo, i: number, sighashType: 1 | 0x81): InputPlan {
  if (sighashType === 1) return kasInput(u, `buyer KAS ${i}`);
  return {
    label: `buyer KAS ${i}`, outpoint: u.outpoint, amount: u.amount, spk: u.spk, daaScore: u.daaScore, covenantId: undefined, budget: BUDGETS_SHOP.p2pk,
    sigscript: P2PK_PLACEHOLDER_SIGSCRIPT, signature: { kind: 'p2pk', offset: 1, signer: u.address, sighashType },
  };
}

function shopContinuation(shop: ShopCell, catalogue: ShopCatalogue = shop.catalogue): OutputPlan {
  return { label: "SHOP'", value: shop.value, spk: shopScript(shop.network, catalogue), binding: { authorizingInput: 0, covenantId: shop.covenantId }, cell: undefined };
}

function fundOutput(shop: ShopCell, q: ShopQuote): OutputPlan {
  return { label: 'fund (purchase price)', value: BigInt(q.priceKas) * SHOP_SOMPI_PER_KAS, spk: shopFundScript(shop.network), binding: undefined, cell: undefined };
}

function feeFields(o: ShopFeeOptions): { feeMargin: bigint; feerate?: bigint } {
  return { feeMargin: 0n, ...(o.feerate === undefined ? {} : { feerate: o.feerate }) };
}

function assembled(plan: TxPlan): AssembledTx {
  try {
    return assemble(plan);
  } catch (e) {
    refuse('assemble', (e as Error).message);
  }
}

function requireFunding(funding: readonly FundingUtxo[]): void {
  if (funding.length === 0) refuse('funding', 'no funding');
  for (const u of funding) if (xOnlyOfP2pkScript(u.spk) === undefined) refuse('funding', `${u.outpoint.txid}:${u.outpoint.index} is not a Schnorr P2PK UTXO`);
}

/* -------------------------------------------------------------------------- */
/* open                                                                        */
/* -------------------------------------------------------------------------- */

export interface ShopOpenParams extends ShopFeeOptions {
  readonly shop: ShopCell;
  /** 0: one item (slot `index`); 1: bundle `index`. */
  readonly kind: 0 | 1;
  readonly index: number;
  /** The buyer's P2PK UTXOs; the first must be the owner's own (its signature binds the Locker to the owner). */
  readonly funding: readonly FundingUtxo[];
  readonly changeAddress: string;
  /** The Locker's owner (a Schnorr P2PK address). */
  readonly ownerAddress: string;
  /** The price the buyer saw, whole KAS: refused when the catalogue now asks something else. */
  readonly expectedPriceKas?: number;
}

export function buildShopOpen(p: ShopOpenParams): ShopBuilt {
  requireShop(p.shop);
  requireFunding(p.funding);
  const ownerSpk = p2pkScript(p.ownerAddress);
  const ownerPk = xOnlyOfP2pkScript(ownerSpk);
  if (ownerPk === undefined) refuse('owner', 'the owner address is not a Schnorr P2PK address');
  if (!bytesEqual(p.funding[0]!.spk, ownerSpk)) refuse('owner', 'the first funding UTXO must be the owner\'s own (input 1 authorises the Locker)');
  const q = shopQuote(p.shop.catalogue, p.kind, p.index, new Uint8Array(32));
  if (q === undefined) refuse('nothing-to-buy', `kind ${p.kind} index ${p.index} is not on sale`);
  if (p.expectedPriceKas !== undefined && p.expectedPriceKas !== q.priceKas) refuse('price', `the catalogue asks ${q.priceKas} KAS, the buyer saw ${p.expectedPriceKas}`);
  const state: LockerState = { shopId: fromHex(p.shop.covenantId), ownerPk, owned: q.newOwned, version: 1n };
  const plan: TxPlan = {
    name: 'shop open',
    inputs: [shopInput(p.shop, 'SHOP open()', BUDGETS_SHOP.shopOpen, shopOpenSigScript(p.shop, p.kind, p.index, q.newOwned, ownerPk, 1), undefined), ...p.funding.map((u, i) => buyerInput(u, i, 1))],
    outputs: [
      shopContinuation(p.shop),
      { label: 'LOCKER (genesis)', value: SHOP_LOCKER_KAS, spk: lockerScript(state), binding: undefined, cell: undefined },
      fundOutput(p.shop, q),
    ],
    residual: changeTo(p2pkScript(p.changeAddress)),
    genesisGroups: [{ authorizingInput: 0, outputs: [1] }],
    payload: encodeShopReceipt({ code: q.code, priceKas: q.priceKas, newOwned: q.newOwned }),
    ...feeFields(p),
  };
  const built = assembled(plan);
  const k = built.genesis[0]!.covenantId;
  const fee = checkShopTx('open', built, p.shop, { outpoint: { txid: built.txid, index: 1 }, value: SHOP_LOCKER_KAS, covenantId: k, state, daaScore: 0n });
  return {
    kind: 'open', built, fee, quote: q,
    shop: { ...p.shop, outpoint: { txid: built.txid, index: 0 }, daaScore: 0n },
    locker: { outpoint: { txid: built.txid, index: 1 }, value: SHOP_LOCKER_KAS, covenantId: k, state, daaScore: 0n },
  };
}

/* -------------------------------------------------------------------------- */
/* buy                                                                         */
/* -------------------------------------------------------------------------- */

export interface ShopBuyParams extends ShopFeeOptions {
  readonly shop: ShopCell;
  readonly locker: LockerCell;
  readonly kind: 0 | 1;
  readonly index: number;
  /** The buyer's P2PK UTXOs (fee and price). */
  readonly funding: readonly FundingUtxo[];
  readonly changeAddress: string;
  /** 0x81 (default: re-pointable) or 1 for a wallet that cannot sign ANYONECANPAY. */
  readonly sighashType?: 1 | 0x81;
  readonly expectedPriceKas?: number;
}

export function buildShopBuy(p: ShopBuyParams): ShopBuilt {
  requireShop(p.shop);
  requireLocker(p.locker, p.shop);
  requireFunding(p.funding);
  const ht = p.sighashType ?? 0x81;
  const q = shopQuote(p.shop.catalogue, p.kind, p.index, p.locker.state.owned);
  if (q === undefined) refuse('nothing-to-buy', `kind ${p.kind} index ${p.index}: not on sale or already owned`);
  if (p.expectedPriceKas !== undefined && p.expectedPriceKas !== q.priceKas) refuse('price', `the catalogue asks ${q.priceKas} KAS, the buyer saw ${p.expectedPriceKas}`);
  const next: LockerState = { ...p.locker.state, owned: q.newOwned };
  const lsig = lockerBuySigScript(p.locker, q.newOwned);
  const plan: TxPlan = {
    name: 'shop buy',
    inputs: [
      shopInput(p.shop, 'SHOP buy()', BUDGETS_SHOP.shopBuy, shopBuySigScript(p.shop, p.kind, p.index, q.newOwned), undefined),
      lockerInput(p.locker, 'LOCKER buy()', lsig.sigscript, lsig.offset, ht),
      ...p.funding.map((u, i) => buyerInput(u, i, ht)),
    ],
    outputs: [
      shopContinuation(p.shop),
      { label: "LOCKER'", value: p.locker.value, spk: lockerScript(next), binding: { authorizingInput: 1, covenantId: p.locker.covenantId }, cell: undefined },
      fundOutput(p.shop, q),
    ],
    residual: changeTo(p2pkScript(p.changeAddress)),
    genesisGroups: [],
    payload: encodeShopReceipt({ code: q.code, priceKas: q.priceKas, newOwned: q.newOwned }),
    ...feeFields(p),
  };
  const built = assembled(plan);
  const fee = checkShopTx('buy', built, p.shop, p.locker);
  return {
    kind: 'buy', built, fee, quote: q,
    shop: { ...p.shop, outpoint: { txid: built.txid, index: 0 }, daaScore: 0n },
    locker: { ...p.locker, outpoint: { txid: built.txid, index: 1 }, state: next, daaScore: 0n },
  };
}

/**
 * Move a signed purchase onto a newer Shop cell (another buyer spent the one it named): the same plan with input 0
 * at `shop`, every signature copied unchanged. Only a buy whose every signature is SIGHASH_ALL|ANYONECANPAY, onto a
 * cell of the same lineage, program and value: then every output, the fee and the payload are byte-identical and the
 * signatures (which do not cover input 0) stay valid. Anything else is refused, and the caller rebuilds and asks the
 * wallet again (a catalogue change, a SIGHASH_ALL signature, an open).
 */
export function repointShopPurchase(signed: AssembledTx, shop: ShopCell): AssembledTx {
  const plan = signed.plan;
  const in0 = plan.inputs[0];
  if (in0 === undefined || in0.cellKind !== 'shop' || plan.inputs[1]?.cellKind !== 'locker') refuse('repoint', 'not a shop buy (an open cannot be re-pointed: K derives from the Shop outpoint)');
  if (signed.inputsToSign.some((s) => s.slot.sighashType !== 0x81)) refuse('repoint', 'a signature is not SIGHASH_ALL|ANYONECANPAY: the wallet must sign again');
  if (in0.covenantId !== shop.covenantId) refuse('repoint', 'another Shop lineage');
  if (!bytesEqual(in0.spk, shopScript(shop.network, shop.catalogue)) || in0.amount !== shop.value) refuse('repoint', 'the Shop cell carries another catalogue or value: rebuild at the current price');
  if (in0.outpoint.txid === shop.outpoint.txid && in0.outpoint.index === shop.outpoint.index) refuse('repoint', 'the same Shop cell');
  const next = assemble({ ...plan, inputs: [{ ...in0, outpoint: shop.outpoint, daaScore: shop.daaScore }, ...plan.inputs.slice(1)] });
  const a = plainTx(signed);
  const b = plainTx(next);
  const same = (x: unknown): string => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  if (same(a.outputs) !== same(b.outputs) || a.payload !== b.payload || next.fee !== signed.fee) refuse('repoint', 'the re-pointed transaction differs beyond input 0');
  const from = signed.tx.inputs;
  const ins = next.tx.inputs;
  for (let i = 1; i < ins.length; i++) ins[i]!.signatureScript = from[i]!.signatureScript;
  next.tx.inputs = ins;
  if (next.tx.id !== next.txid) refuse('repoint', 'txid moved while copying signatures');
  checkShopTx('buy', next, shop, undefined);
  return next;
}

/* -------------------------------------------------------------------------- */
/* setCatalogue, retire, close                                                 */
/* -------------------------------------------------------------------------- */

export interface ShopSetCatalogueParams extends ShopFeeOptions {
  readonly shop: ShopCell;
  /** The new admin key (default: unchanged), prices and bundles; the version is the current one + 1. */
  readonly adminPk?: Uint8Array;
  readonly prices: Uint8Array;
  readonly bundles: Uint8Array;
  /** The admin's P2PK UTXOs (the fee). */
  readonly funding: readonly FundingUtxo[];
  readonly changeAddress: string;
}

export function buildSetCatalogue(p: ShopSetCatalogueParams): ShopBuilt {
  requireShop(p.shop);
  requireFunding(p.funding);
  const next: ShopCatalogue = { version: p.shop.catalogue.version + 1n, adminPk: p.adminPk ?? p.shop.catalogue.adminPk, prices: p.prices, bundles: p.bundles };
  const problem = shopCatalogueStateProblem(next);
  if (problem !== undefined) refuse('catalogue', problem);
  const sig = shopSetCatalogueSigScript(p.shop, next);
  const plan: TxPlan = {
    name: 'shop setCatalogue',
    inputs: [shopInput(p.shop, 'SHOP setCatalogue()', BUDGETS_SHOP.shopSetCatalogue, sig.sigscript, sig.offset), ...p.funding.map((u, i) => kasInput(u, `admin KAS ${i}`))],
    outputs: [shopContinuation(p.shop, next)],
    residual: changeTo(p2pkScript(p.changeAddress)),
    genesisGroups: [],
    payload: encodeCatalogueRecord(next.version),
    ...feeFields(p),
  };
  const built = assembled(plan);
  const fee = checkShopTx('setCatalogue', built, p.shop, undefined);
  return { kind: 'setCatalogue', built, fee, quote: undefined, shop: { ...p.shop, catalogue: next, outpoint: { txid: built.txid, index: 0 }, daaScore: 0n }, locker: undefined };
}

export function buildShopRetire(p: { readonly shop: ShopCell } & ShopFeeOptions): ShopBuilt {
  requireShop(p.shop);
  const plan: TxPlan = {
    name: 'shop retire',
    inputs: [shopInput(p.shop, 'SHOP retire()', BUDGETS_SHOP.shopRetire, shopRetireSigScript(p.shop), 1)],
    outputs: [],
    residual: { label: 'fund (the Shop\'s KAS)', spk: shopFundScript(p.shop.network), binding: undefined, cell: undefined, minimum: p.shop.value - SHOP_RETIRE_FEE_CAP, dropBelow: undefined },
    genesisGroups: [],
    payload: new Uint8Array(0),
    ...feeFields(p),
  };
  const built = assembled(plan);
  const fee = checkShopTx('retire', built, p.shop, undefined);
  return { kind: 'retire', built, fee, quote: undefined, shop: undefined, locker: undefined };
}

export function buildLockerClose(p: { readonly locker: LockerCell } & ShopFeeOptions): ShopBuilt {
  requireLocker(p.locker, undefined);
  const owner = concat(Uint8Array.of(0x20), p.locker.state.ownerPk, Uint8Array.of(0xac));
  const plan: TxPlan = {
    name: 'locker close',
    inputs: [lockerInput(p.locker, 'LOCKER close()', lockerCloseSigScript(p.locker), 1, 1)],
    outputs: [],
    residual: { label: 'owner (the Locker\'s KAS)', spk: owner, binding: undefined, cell: undefined, minimum: p.locker.value - SHOP_CLOSE_FEE_CAP, dropBelow: undefined },
    genesisGroups: [],
    payload: new Uint8Array(0),
    ...feeFields(p),
  };
  const built = assembled(plan);
  const fee = checkShopTx('close', built, undefined, p.locker);
  return { kind: 'close', built, fee, quote: undefined, shop: undefined, locker: undefined };
}

/* -------------------------------------------------------------------------- */
/* the pre-broadcast check                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Re-derive the programs' rules from the assembled transaction: the layout, every script, value and binding, the fund
 * output against the receipt and the catalogue's price, the payload, the fee. Returns the fee.
 */
export function checkShopTx(kind: ShopTxKind, built: AssembledTx, shop: ShopCell | undefined, locker: LockerCell | undefined): bigint {
  const t = plainTx(built);
  const ins = built.plan.inputs;
  const outs = t.outputs.map((o) => ({ value: o.value, script: fromHex(o.script), binding: o.covenant, version: o.scriptVersion }));
  if (outs.some((o) => o.version !== 0)) refuse('self-check', 'an output script is not version 0');
  const sumIn = ins.reduce((a, i) => a + i.amount, 0n);
  const fee = sumIn - outs.reduce((a, o) => a + o.value, 0n);
  if (fee !== built.fee) refuse('self-check', `fee ${fee} differs from the assembled fee ${built.fee}`);
  const minFee = BigInt(built.masses.max) * (built.plan.feerate ?? FEERATE_SOMPI_PER_GRAM);
  if (fee < minFee) refuse('self-check', `fee ${fee} below the minimum ${minFee}`);
  if (t.lockTime !== 0n) refuse('self-check', 'a shop transaction has no lock time');
  if (outs.length > SHOP_MAX_OUTPUTS) refuse('self-check', `more than ${SHOP_MAX_OUTPUTS} outputs`);
  const payload = fromHex(t.payload);
  const unboundFrom = (first: number): void => {
    for (let i = first; i < outs.length; i++) if (outs[i]!.binding !== null) refuse('self-check', `output ${i} is covenant-bound`);
  };
  if (kind === 'open' || kind === 'buy') {
    if (shop === undefined) refuse('self-check', 'no Shop');
    const in0 = ins[0]!;
    if (in0.cellKind !== 'shop' || in0.covenantId !== shop.covenantId || !bytesEqual(in0.spk, shopScript(shop.network, shop.catalogue)) || in0.amount !== shop.value) refuse('self-check', 'input 0 is not the Shop');
    const lockerIns = ins.filter((i) => i.cellKind === 'locker');
    if (ins.slice(kind === 'buy' ? 2 : 1).some((i) => i.cellKind !== undefined)) refuse('self-check', 'a covenant input past the Shop and the Locker');
    if (outs.length < 3) refuse('self-check', 'a purchase has Shop\', the Locker and the fund');
    const o0 = outs[0]!;
    if (!bytesEqual(o0.script, in0.spk) || o0.value !== shop.value || o0.binding?.authorizingInput !== 0 || o0.binding.covenantId !== shop.covenantId) refuse('self-check', 'output 0 is not the unchanged Shop');
    unboundFrom(2);
    const r = decodeShopReceipt(payload);
    if (r === undefined) refuse('self-check', 'the payload is not a KG 01 09 receipt');
    const o1 = outs[1]!;
    if (kind === 'buy') {
      const l = lockerIns[0];
      if (lockerIns.length !== 1 || ins[1]!.cellKind !== 'locker' || l === undefined) refuse('self-check', 'input 1 is not the one Locker');
      if (o1.binding?.authorizingInput !== 1 || o1.binding.covenantId !== l.covenantId || o1.value < l.amount) refuse('self-check', 'output 1 is not the Locker\'s continuation');
      if (locker !== undefined && (l.covenantId !== locker.covenantId || !bytesEqual(l.spk, lockerScript(locker.state)))) refuse('self-check', 'input 1 is not the Locker');
    } else {
      if (lockerIns.length !== 0) refuse('self-check', 'an open spends no Locker');
      if (o1.binding?.authorizingInput !== 0 || o1.value !== SHOP_LOCKER_KAS) refuse('self-check', 'output 1 is not a new Locker');
    }
    // `locker` is the Locker spent (buy) or the one predicted (open); a re-point passes none and keeps the signed outputs.
    if (locker !== undefined) {
      const owned = kind === 'buy' ? locker.state.owned : new Uint8Array(32);
      const code = r.code;
      const q = shopQuote(shop.catalogue, code >= 0x8000 ? 1 : 0, code >= 0x8000 ? code - 0x8000 : code, owned);
      if (q === undefined || q.priceKas !== r.priceKas || !bytesEqual(q.newOwned, r.newOwned)) refuse('self-check', 'the receipt is not the catalogue\'s price for this Locker');
      if (!bytesEqual(o1.script, lockerScript({ ...locker.state, owned: r.newOwned }))) refuse('self-check', 'output 1 does not hold the receipt\'s owned set');
      if (toHex(locker.state.shopId) !== shop.covenantId) refuse('self-check', 'the Locker names another Shop');
    }
    const o2 = outs[2]!;
    if (!bytesEqual(o2.script, shopFundScript(shop.network)) || o2.value < BigInt(r.priceKas) * SHOP_SOMPI_PER_KAS) refuse('self-check', 'output 2 does not pay the fund the price');
    return fee;
  }
  if (kind === 'setCatalogue') {
    if (shop === undefined) refuse('self-check', 'no Shop');
    if (ins[0]?.cellKind !== 'shop' || ins.slice(1).some((i) => i.cellKind !== undefined)) refuse('self-check', 'the Shop and the admin\'s KAS only');
    const o0 = outs[0]!;
    if (o0.value !== shop.value || o0.binding?.authorizingInput !== 0 || o0.binding.covenantId !== shop.covenantId) refuse('self-check', 'output 0 is not the Shop with its value');
    unboundFrom(1);
    if (payload.length !== 6 || payload[3] !== 0x0c || ((payload[4]! << 8) | payload[5]!) !== Number(shop.catalogue.version + 1n)) refuse('self-check', 'the payload is not the catalogue record of version + 1');
    return fee;
  }
  if (kind === 'retire') {
    if (shop === undefined) refuse('self-check', 'no Shop');
    if (ins.length !== 1 || outs.length !== 1) refuse('self-check', 'a retire has the Shop and the fund output');
    unboundFrom(0);
    if (!bytesEqual(outs[0]!.script, shopFundScript(shop.network))) refuse('self-check', 'a retire pays the fund');
    if (fee > SHOP_RETIRE_FEE_CAP) refuse('fee', `fee ${fee} above the retire cap ${SHOP_RETIRE_FEE_CAP}`);
    return fee;
  }
  if (locker === undefined) refuse('self-check', 'no Locker');
  if (ins.length !== 1 || outs.length !== 1) refuse('self-check', 'a close has the Locker and the owner\'s output');
  unboundFrom(0);
  if (!bytesEqual(outs[0]!.script, concat(Uint8Array.of(0x20), locker.state.ownerPk, Uint8Array.of(0xac)))) refuse('self-check', 'a close pays the owner');
  if (fee > SHOP_CLOSE_FEE_CAP) refuse('fee', `fee ${fee} above the close cap ${SHOP_CLOSE_FEE_CAP}`);
  return fee;
}
