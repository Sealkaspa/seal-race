/**
 * The game's five RaceDeposit transactions, unsigned, with their exact
 * minimum fee, plus `checkDepositSpend`: the rules re-derived from a finished transaction, which the game server runs
 * on every transaction a tab hands it before relaying and the tab runs before signing.
 *
 *   buildDepositFunding  P2PK inputs (the sponsor wallet; the player's wallet) → 1 to 3 coins at the deposit address + change
 *   buildRecord          session key: the coin back to itself less the fee, a moves or chat payload
 *   buildWithdraw        session key: the coin to the owner's P2PK less the fee
 *   buildReclaim         the owner's wallet, no session key: the whole coin to the owner, the fee from the owner's input
 *   buildRefundExpired   nobody signs: after expiryDaa, the coin to the owner less the fee
 *
 * Sigscripts: `41 sig65 | 04 tag | push(R)` for record and withdraw (the 65-byte slot at offset 1), `OP_1 | 04 tag |
 * push(R)` for reclaim (owner input index 1), `04 tag | push(R)` for refundExpired; P2PK inputs `41 sig65`.
 */
import { bytesEqual, concat, encodePushMinimal, fromHex } from '@kasseal/codec';
import { P2PK_OUTPUT_FLOOR } from './deps.ts';
import { COIN_MIN, DEPOSIT_COINS_MAX, STANDARD_TX_MASS, fundingStorageOf, splitDeposit } from './budget.ts';
import { MOVES_PER_BATCH_MAX } from './payload.ts';
import {
  BUDGETS, DEPOSIT_MIN, MIN_KEEP, RACE_DEPOSIT_TAGS, RECORD_FEE_CAP, REFUND_FEE_CAP, WITHDRAW_FEE_CAP, decodeDepositProgram, depositProgram, depositScript, depositStateProblem,
  p2pkScriptOf, xOnlyOfP2pkScript, type DepositState,
} from './raceDeposit.ts';
import { NATIVE_LANE, feeOf, feerateOr, isLaneId, massesOf, settleFee, txidOf, type ChainTx, type Outpoint, type TxIn } from './tx.ts';

/** A live deposit coin. */
export interface DepositCoin {
  readonly outpoint: Outpoint;
  readonly value: bigint;
  readonly state: DepositState;
}

/** A P2PK UTXO (sponsor funding, the owner's input of a reclaim). */
export interface P2pkUtxo {
  readonly outpoint: Outpoint;
  readonly amount: bigint;
  /** `20 <xonly> ac`. */
  readonly spk: Uint8Array;
}

export type DepositTxKind = 'deposit' | 'record' | 'withdraw' | 'reclaim' | 'refundExpired';

/** A transaction the builder or the relay check refuses: `rule` names the rule. */
export class DepositRefused extends Error {
  readonly rule: string;
  constructor(rule: string, detail: string) {
    super(`race deposit ${rule}: ${detail}`);
    this.name = 'DepositRefused';
    this.rule = rule;
  }
}
const refuse = (rule: string, detail: string): never => {
  throw new DepositRefused(rule, detail);
};

export interface Built {
  readonly kind: DepositTxKind;
  readonly tx: ChainTx;
  readonly txid: string;
  readonly fee: bigint;
  /** The coin this transaction creates (deposit: its first coin; record): chain the next record on it. */
  readonly next: DepositCoin | undefined;
  /** A deposit's coins (outputs 0..n-1 at the deposit address), in order. */
  readonly coins?: readonly DepositCoin[];
  /** Input indexes to sign, and with what (`session` = the tab's key, `wallet` = the payer's / owner's wallet). */
  readonly toSign: readonly { index: number; by: 'session' | 'wallet' }[];
}

const SLOT = new Uint8Array(65);
/** `41 <65 zero bytes>`: a P2PK signature slot. */
export const P2PK_SIGSCRIPT_SLOT = concat(Uint8Array.of(0x41), SLOT);
/** Byte offset of the 65-byte signature slot in a session-signed or P2PK sigscript. */
export const SIG_SLOT_OFFSET = 1;

const tagPush = (entry: keyof typeof RACE_DEPOSIT_TAGS): Uint8Array => concat(Uint8Array.of(0x04), fromHex(RACE_DEPOSIT_TAGS[entry]));

export function sessionSigScript(entry: 'record' | 'withdraw', s: DepositState): Uint8Array {
  return concat(encodePushMinimal(SLOT), tagPush(entry), encodePushMinimal(depositProgram(s)));
}
/** The owner's input sits at index 1, pushed as OP_1. */
export function reclaimSigScript(s: DepositState): Uint8Array {
  return concat(Uint8Array.of(0x51), tagPush('reclaim'), encodePushMinimal(depositProgram(s)));
}
export function refundSigScript(s: DepositState): Uint8Array {
  return concat(tagPush('refundExpired'), encodePushMinimal(depositProgram(s)));
}

function coinInput(c: DepositCoin, sigScript: Uint8Array, budget: number): TxIn {
  return { outpoint: c.outpoint, amount: c.value, spk: depositScript(c.state), sigScript, budget, sequence: 0n };
}
function p2pkInput(u: P2pkUtxo): TxIn {
  if (xOnlyOfP2pkScript(u.spk) === undefined) refuse('funding', `${u.outpoint.txid}:${u.outpoint.index} is not a Schnorr P2PK UTXO`);
  return { outpoint: u.outpoint, amount: u.amount, spk: u.spk, sigScript: P2PK_SIGSCRIPT_SLOT, budget: BUDGETS.p2pk, sequence: 0n };
}
function requireCoin(c: DepositCoin): void {
  const p = depositStateProblem(c.state);
  if (p !== undefined) refuse('state', p);
  if (c.value <= 0n) refuse('value', 'the coin has no value');
}

// ---------------------------------------------------------------- deposit (sponsor)

export interface DepositFundingParams {
  readonly state: DepositState;
  /** The deposit's value (at least DEPOSIT_MIN), split evenly over the coins; the fee is paid on top from `funding`. */
  readonly value: bigint;
  /** Coins at the deposit address, 1..DEPOSIT_COINS_MAX (default 1; the tab uses `coinsFor(value)`). */
  readonly coins?: number;
  readonly funding: readonly P2pkUtxo[];
  /** Change script (the payer's P2PK). Change below 0.1 KAS goes to the fee. */
  readonly changeSpk: Uint8Array;
  readonly feerate?: bigint;
}

export function buildDepositFunding(p: DepositFundingParams): Built {
  const prob = depositStateProblem(p.state);
  if (prob !== undefined) refuse('state', prob);
  if (p.value < DEPOSIT_MIN) refuse('value', `${p.value} sompi is below the ${DEPOSIT_MIN} sompi minimum deposit`);
  if (p.funding.length === 0) refuse('funding', 'no funding');
  if (xOnlyOfP2pkScript(p.changeSpk) === undefined) refuse('change', 'change must be a Schnorr P2PK script');
  const n = p.coins ?? 1;
  if (!Number.isInteger(n) || n < 1 || n > DEPOSIT_COINS_MAX) refuse('coins', `${n} coins: 1..${DEPOSIT_COINS_MAX}`);
  const values = splitDeposit(p.value, n);
  if (values.some((v) => v < COIN_MIN)) refuse('value', `${p.value} sompi in ${n} coins: each coin needs at least ${COIN_MIN}`);
  if (fundingStorageOf(p.value, n) > STANDARD_TX_MASS) refuse('mass', `${n} coins of ${values[1] ?? values[0]} sompi: storage mass above the standard ${STANDARD_TX_MASS} g`);
  const inputs = p.funding.map(p2pkInput);
  const total = inputs.reduce((a, i) => a + i.amount, 0n);
  const coinSpk = depositScript(p.state);
  const feerate = feerateOr(p.feerate);
  const DROP = 10_000_000n;
  const make = (fee: bigint, change: boolean): ChainTx => {
    const rest = total - p.value - fee;
    const outputs = values.map((value) => ({ value, spk: coinSpk }));
    if (change) outputs.push({ value: rest, spk: p.changeSpk });
    return { inputs, outputs, lockTime: 0n, payload: new Uint8Array(0) };
  };
  let r = settleFee((fee) => make(fee, total - p.value - fee >= DROP), feerate);
  if (r.tx.outputs.length === n) {
    const fee = total - p.value;
    if (fee < r.fee) refuse('funding', `${total} sompi do not cover ${p.value} + fee ${r.fee}`);
    r = { ...r, tx: make(fee, false), fee };
  }
  if (feeOf(r.tx) !== r.fee) refuse('self-check', 'fee mismatch');
  checkDepositSpend('deposit', r.tx, undefined);
  const txid = txidOf(r.tx);
  const coins = values.map((value, index) => ({ outpoint: { txid, index }, value, state: p.state }));
  return {
    kind: 'deposit', tx: r.tx, txid, fee: r.fee, next: coins[0], coins,
    toSign: inputs.map((_, index) => ({ index, by: 'wallet' as const })),
  };
}

// ---------------------------------------------------------------- record

export interface RecordParams {
  readonly coin: DepositCoin;
  /** A `KG 01 08` moves batch (one move in every-move mode) or a `KG 01 0B` chat line. */
  readonly payload: Uint8Array;
  readonly feerate?: bigint;
  /** The Seal Race lane id (KIP-21, 20 bytes hex); undefined = native. Unverified rules: see `ChainTx.subnetworkId`. */
  readonly lane?: string;
}

/** Payload cap of a record (bytes): a 77-move batch is 255 B; the contract does not read it. */
export const RECORD_PAYLOAD_MAX = 24 + 3 * MOVES_PER_BATCH_MAX;

export function buildRecord(p: RecordParams): Built {
  const c = p.coin;
  requireCoin(c);
  if (p.payload.length > RECORD_PAYLOAD_MAX) refuse('payload', `${p.payload.length} bytes, at most ${RECORD_PAYLOAD_MAX}`);
  const spk = depositScript(c.state);
  if (p.lane !== undefined && !isLaneId(p.lane)) refuse('lane', `${p.lane} is not a lane id`);
  const lane = p.lane === undefined ? {} : { subnetworkId: p.lane, gas: 0n };
  const input = coinInput(c, sessionSigScript('record', c.state), BUDGETS.record);
  const r = settleFee((fee) => ({ inputs: [input], outputs: [{ value: c.value - fee, spk }], lockTime: 0n, payload: p.payload, ...lane }), feerateOr(p.feerate));
  const kept = c.value - r.fee;
  if (kept < MIN_KEEP) refuse('floor', `the coin would keep ${kept} sompi, below the floor ${MIN_KEEP}: withdraw or top up`);
  if (r.fee > RECORD_FEE_CAP) refuse('fee', `fee ${r.fee} above the record cap ${RECORD_FEE_CAP}`);
  checkDepositSpend('record', r.tx, c);
  const txid = txidOf(r.tx);
  return { kind: 'record', tx: r.tx, txid, fee: r.fee, next: { outpoint: { txid, index: 0 }, value: kept, state: c.state }, toSign: [{ index: 0, by: 'session' }] };
}

// ---------------------------------------------------------------- withdraw, refundExpired

export function buildWithdraw(p: { coin: DepositCoin; feerate?: bigint }): Built {
  const c = p.coin;
  requireCoin(c);
  const owner = p2pkScriptOf(c.state.ownerPk);
  const input = coinInput(c, sessionSigScript('withdraw', c.state), BUDGETS.withdraw);
  const r = settleFee((fee) => ({ inputs: [input], outputs: [{ value: c.value - fee, spk: owner }], lockTime: 0n, payload: new Uint8Array(0) }), feerateOr(p.feerate));
  if (c.value - r.fee < P2PK_OUTPUT_FLOOR) refuse('floor', 'the rest is below the P2PK output floor');
  checkDepositSpend('withdraw', r.tx, c);
  return { kind: 'withdraw', tx: r.tx, txid: txidOf(r.tx), fee: r.fee, next: undefined, toSign: [{ index: 0, by: 'session' }] };
}

export function buildRefundExpired(p: { coin: DepositCoin; virtualDaa: bigint; feerate?: bigint }): Built {
  const c = p.coin;
  requireCoin(c);
  if (p.virtualDaa <= c.state.expiryDaa) refuse('expiry', `expiry ${c.state.expiryDaa} is not below the virtual DAA score ${p.virtualDaa}`);
  const owner = p2pkScriptOf(c.state.ownerPk);
  const input = coinInput(c, refundSigScript(c.state), BUDGETS.refundExpired);
  const r = settleFee((fee) => ({ inputs: [input], outputs: [{ value: c.value - fee, spk: owner }], lockTime: c.state.expiryDaa, payload: new Uint8Array(0) }), feerateOr(p.feerate));
  if (c.value - r.fee < P2PK_OUTPUT_FLOOR) refuse('floor', 'the rest is below the P2PK output floor');
  checkDepositSpend('refundExpired', r.tx, c);
  return { kind: 'refundExpired', tx: r.tx, txid: txidOf(r.tx), fee: r.fee, next: undefined, toSign: [] };
}

// ---------------------------------------------------------------- reclaim

export function buildReclaim(p: { coin: DepositCoin; ownerFunding: readonly P2pkUtxo[]; feerate?: bigint }): Built {
  const c = p.coin;
  requireCoin(c);
  const owner = p2pkScriptOf(c.state.ownerPk);
  if (p.ownerFunding.length === 0) refuse('authority', 'a reclaim needs one of the owner\'s own UTXOs');
  for (const u of p.ownerFunding) if (!bytesEqual(u.spk, owner)) refuse('authority', `${u.outpoint.txid}:${u.outpoint.index} is not the owner's P2PK`);
  const inputs = [coinInput(c, reclaimSigScript(c.state), BUDGETS.reclaim), ...p.ownerFunding.map(p2pkInput)];
  const ownerIn = p.ownerFunding.reduce((a, u) => a + u.amount, 0n);
  const DROP = 10_000_000n;
  const make = (fee: bigint, change: boolean): ChainTx => {
    const outputs = [{ value: c.value, spk: owner }];
    if (change) outputs.push({ value: ownerIn - fee, spk: owner });
    return { inputs, outputs, lockTime: 0n, payload: new Uint8Array(0) };
  };
  const feerate = feerateOr(p.feerate);
  let r = settleFee((fee) => make(fee, ownerIn - fee >= DROP), feerate);
  if (r.tx.outputs.length === 1) {
    if (ownerIn < r.fee) refuse('authority', `the owner's ${ownerIn} sompi do not cover the fee ${r.fee}`);
    r = { ...r, tx: make(ownerIn, false), fee: ownerIn };
  }
  checkDepositSpend('reclaim', r.tx, c);
  return { kind: 'reclaim', tx: r.tx, txid: txidOf(r.tx), fee: r.fee, next: undefined, toSign: inputs.slice(1).map((_, k) => ({ index: k + 1, by: 'wallet' as const })) };
}

// ---------------------------------------------------------------- the check

/**
 * Re-derive the contract's rules and the game's own from a transaction alone. Returns the fee; throws
 * `DepositRefused` on anything the program would refuse or the game does not make: wrong input or output counts,
 * a payment to anything but the deposit itself (record) or its owner, a fee above its cap, a record below the floor,
 * a payload where none belongs, a wrong lock time, a fee below the node's minimum.
 */
export function checkDepositSpend(kind: DepositTxKind, tx: ChainTx, c: DepositCoin | undefined): bigint {
  const fee = feeOf(tx);
  if (fee < 0n) refuse('self-check', 'outputs exceed inputs');
  const minimum = (): bigint => {
    const min = massesOf(tx).minFee;
    if (fee < min) refuse('fee', `fee ${fee} below the minimum ${min}`);
    return fee;
  };
  if (kind === 'deposit') {
    if ((tx.subnetworkId ?? NATIVE_LANE) !== NATIVE_LANE) refuse('lane', 'a deposit is native');
    if (tx.inputs.some((i) => xOnlyOfP2pkScript(i.spk) === undefined)) refuse('shape', 'a deposit spends P2PK UTXOs only');
    if (tx.lockTime !== 0n) refuse('shape', 'a deposit has no lock time');
    // 1..3 coins at one deposit script (outputs 0..n-1), then at most one P2PK change output
    const spk = tx.outputs[0]?.spk;
    let n = 0;
    if (spk !== undefined && xOnlyOfP2pkScript(spk) === undefined) while (n < tx.outputs.length && bytesEqual(tx.outputs[n]!.spk, spk)) n++;
    if (n < 1 || n > DEPOSIT_COINS_MAX) refuse('shape', `a deposit has 1..${DEPOSIT_COINS_MAX} coins at one deposit address`);
    if (tx.outputs.length > n + 1) refuse('shape', 'a deposit has its coins and at most a change output');
    if (tx.outputs.length === n + 1 && xOnlyOfP2pkScript(tx.outputs[n]!.spk) === undefined) refuse('shape', 'change is not a P2PK output');
    const coins = tx.outputs.slice(0, n);
    if (coins.reduce((a, o) => a + o.value, 0n) < DEPOSIT_MIN) refuse('value', 'deposit below the minimum');
    if (n > 1 && coins.some((o) => o.value < COIN_MIN)) refuse('value', 'a coin below the floor plus one record');
    if (massesOf(tx).storage > Number(STANDARD_TX_MASS)) refuse('mass', 'storage mass above the standard transaction mass');
    return minimum();
  }
  if (c === undefined) return refuse('self-check', 'no coin');
  const own = depositScript(c.state);
  const owner = p2pkScriptOf(c.state.ownerPk);
  const first = tx.inputs[0];
  if (!first || first.outpoint.txid !== c.outpoint.txid || first.outpoint.index !== c.outpoint.index) refuse('coin', 'input 0 is not the deposit coin');
  if (!bytesEqual(first!.spk, own) || first!.amount !== c.value) refuse('coin', 'input 0 does not carry the coin\'s script and value');
  for (const i of tx.inputs.slice(1)) if (!bytesEqual(i.spk, owner)) refuse('shape', 'a second input that is not the owner\'s P2PK');
  const one = tx.inputs.length === 1 && tx.outputs.length === 1;
  // a lane is allowed on records only (moves and chat); withdraw, reclaim and refund stay native
  const lane = tx.subnetworkId ?? NATIVE_LANE;
  if (lane !== NATIVE_LANE && (kind !== 'record' || !isLaneId(lane))) refuse('lane', `a ${kind} is native`);
  if ((tx.gas ?? 0n) !== 0n) refuse('lane', 'gas is 0 (lane gas rules unverified)');
  switch (kind) {
    case 'record':
      if (!one) refuse('shape', 'a record has one input and one output');
      if (!bytesEqual(tx.outputs[0]!.spk, own)) refuse('payee', 'a record pays the deposit itself');
      if (tx.outputs[0]!.value < MIN_KEEP) refuse('floor', 'a record keeps the floor');
      if (fee > RECORD_FEE_CAP) refuse('fee', `fee ${fee} above the record cap`);
      if (tx.payload.length > RECORD_PAYLOAD_MAX) refuse('payload', 'payload too large');
      if (tx.lockTime !== 0n) refuse('shape', 'a record has no lock time');
      break;
    case 'withdraw':
    case 'refundExpired':
      if (!one) refuse('shape', `a ${kind} has one input and one output`);
      if (!bytesEqual(tx.outputs[0]!.spk, owner)) refuse('payee', `a ${kind} pays the owner`);
      if (fee > (kind === 'withdraw' ? WITHDRAW_FEE_CAP : REFUND_FEE_CAP)) refuse('fee', `fee ${fee} above the ${kind} cap`);
      if (tx.payload.length !== 0) refuse('payload', 'no payload');
      if (kind === 'withdraw' && tx.lockTime !== 0n) refuse('shape', 'a withdraw has no lock time');
      if (kind === 'refundExpired' && tx.lockTime !== c.state.expiryDaa) refuse('shape', 'the refund\'s lock time is the expiry');
      break;
    case 'reclaim':
      if (tx.inputs.length < 2) refuse('shape', 'a reclaim has the owner\'s input');
      if (!bytesEqual(tx.outputs[0]!.spk, owner) || tx.outputs[0]!.value < c.value) refuse('payee', 'output 0 pays the owner the whole coin');
      for (const o of tx.outputs.slice(1)) if (!bytesEqual(o.spk, owner)) refuse('payee', 'every reclaim output pays the owner');
      if (tx.lockTime !== 0n) refuse('shape', 'a reclaim has no lock time');
      break;
  }
  // which entry the sigscript names must match the kind (a record sigscript under a withdraw would fail in the VM anyway)
  const tag = sigScriptEntry(first!.sigScript);
  if (tag !== kind) refuse('entry', `input 0 invokes ${tag ?? 'no entry'}, not ${kind}`);
  return minimum();
}

/** The RaceDeposit entry a sigscript invokes, or undefined. */
export function sigScriptEntry(sig: Uint8Array): DepositTxKind | undefined {
  const tagAt = (o: number): string | undefined => {
    if (sig[o] !== 0x04 || sig.length < o + 5) return undefined;
    const h = Array.from(sig.subarray(o + 1, o + 5), (b) => b.toString(16).padStart(2, '0')).join('');
    return (Object.keys(RACE_DEPOSIT_TAGS) as (keyof typeof RACE_DEPOSIT_TAGS)[]).find((k) => RACE_DEPOSIT_TAGS[k] === h);
  };
  // session entries: 41 sig65 (66 bytes) then the tag; reclaim: OP_1 then the tag; refund: the tag first
  const a = sig[0] === 0x41 ? tagAt(66) : undefined;
  if (a === 'record' || a === 'withdraw') return a;
  if (sig[0] === 0x51 && tagAt(1) === 'reclaim') return 'reclaim';
  if (tagAt(0) === 'refundExpired') return 'refundExpired';
  return undefined;
}

/** The deposit state named by an input's sigscript program (the last push), or undefined. */
export function stateOfSigScript(sig: Uint8Array, entry: DepositTxKind): DepositState | undefined {
  const start = entry === 'record' || entry === 'withdraw' ? 71 : entry === 'reclaim' ? 6 : entry === 'refundExpired' ? 5 : -1;
  if (start < 0 || sig[start] !== 0x4d) return undefined;
  const len = sig[start + 1]! | (sig[start + 2]! << 8);
  if (sig.length !== start + 3 + len) return undefined;
  return decodeDepositProgram(sig.subarray(start + 3));
}
