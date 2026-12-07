/**
 * Transaction assembly (a trimmed copy of the Kasseal transaction builder's assembler, cut down to what the Seal Race
 * Shop builders use): a declarative `TxPlan` (inputs with their sigscripts and budgets, fixed outputs, one residual
 * output, genesis groups, payload) becomes a finalized Kaspa SDK transaction with the exact minimum fee.
 *
 * Conventions: version 1, lockTime 0, native subnetwork, sequence 0, sigOpCount 0; covenant inputs first, funding
 * last; cell outputs before the residual (change or payout); every covenant output carries its
 * `CovenantBinding(authorizingInput, covenantId)` and genesis outputs get theirs from `populateGenesisCovenants`.
 *
 * Order of operations: outputs are fixed first, including the fee, then the transaction is finalized (the SDK caches
 * `Transaction.id`), then signatures are spliced into the sigscripts. The v1 sighash and the txid cover neither
 * sigscripts nor compute budgets, so signing never moves the txid; the builder asserts this by recomputing the KIP-24
 * txid itself.
 *
 * The fee is a fixed point: sigscript sizes are known before signing (the signature slots are zero-filled and 65
 * bytes), only the residual value depends on the fee, and the residual's own storage term depends on its value, so the
 * loop converges in two or three passes.
 */

import { covenantIdKip20, toHex } from '@kasseal/codec';
import { plainTxFromSdk, txidV1, NATIVE_SUBNETWORK_ID, type PlainTx } from './kip24.ts';
import { COVENANT_OUTPUT_FLOOR, FEERATE_SOMPI_PER_GRAM, FeeAboveCeiling, P2PK_OUTPUT_FLOOR, assertMinable, boundedFeerate, feeCeiling, masses, type Masses, type TxShape } from './mass.ts';
import { sdk, type SdkPrivateKey, type SdkTransaction, type SdkTransactionInputInit, type SdkUtxoEntryReference } from './sdk.ts';
import { SCHNORR_SIG_LENGTH, signatureFromP2pkSigScript, spliceSignature } from './sigscript.ts';

/** A transaction outpoint. */
export interface Outpoint {
  /** Transaction id, lowercase hex. */
  readonly txid: string;
  /** Output index. */
  readonly index: number;
}

/** `txid:index`, the key outpoints are compared by. */
export const outpointKey = (o: Outpoint): string => `${o.txid}:${o.index}`;

/** A plain KAS UTXO (P2PK) that funds a transaction or authorizes a genesis group. */
export interface FundingUtxo {
  /** The UTXO's outpoint. */
  readonly outpoint: Outpoint;
  /** Value, sompi. */
  readonly amount: bigint;
  /** Script bytes (version 0). */
  readonly spk: Uint8Array;
  /** DAA score of the block that created it. */
  readonly daaScore: bigint;
  /** The P2PK address it pays. */
  readonly address: string;
}

/** Who signs an input: a P2PK key, the Locker's owner, or the Shop's admin. */
export type SignatureKind = 'p2pk' | 'locker-owner' | 'shop-admin';

/** Where a signature goes and who must produce it. */
export interface SignatureSlot {
  readonly kind: SignatureKind;
  /** Byte offset of the 65-byte `sig64 || hashtype` slot inside the input's sigscript. */
  readonly offset: number;
  /** Signer hint: a P2PK address, or an x-only key (hex). */
  readonly signer: string;
  /**
   * Consensus sighash type byte, what a wallet `signPskt` request takes: SIGHASH_ALL (1), or SIGHASH_ALL|ANYONECANPAY
   * (0x81) for a Shop purchase, whose signatures must not cover the Shop input so the purchase can be re-pointed at a
   * newer Shop cell (shapes/shop.ts).
   */
  readonly sighashType: 1 | 0x81;
}

/** One input of a `TxPlan`. */
export interface InputPlan {
  /** Human-readable label for errors. */
  readonly label: string;
  readonly outpoint: Outpoint;
  readonly amount: bigint;
  readonly spk: Uint8Array;
  readonly daaScore: bigint;
  readonly covenantId: string | undefined;
  readonly budget: number;
  /** Complete sigscript with zero-filled signature slots. */
  readonly sigscript: Uint8Array;
  readonly signature: SignatureSlot | undefined;
  /** The kind of a covenant input (absent for P2PK inputs). */
  readonly cellKind?: InputCellKind;
  /**
   * The input's `sequence` (default 0). A covenant that reads its own age (`this.ageDaa >= N`, compiled to
   * `N OP_CHECKSEQUENCEVERIFY`) needs `sequence >= N` with bit 63 clear, and consensus then requires the UTXO to be at
   * least `sequence` DAA old. Must be below 2^32 (bits 32..63 clear): the relative lock reads the low 32 bits only.
   */
  readonly sequence?: bigint;
}

/** The kind of a covenant input this assembler knows. */
export type InputCellKind = 'shop' | 'locker';

/** The largest input sequence a plan may carry: bits 32..63 clear (bit 63 would disable the relative lock). */
export const MAX_INPUT_SEQUENCE = 0xffff_ffffn;

/** The state a plan predicts for a covenant output (the Shop builders predict none). */
export type PredictedState = { readonly kind: string; readonly state: unknown };

/** A covenant cell the plan creates; `covenantId` is undefined for a genesis output until derived. */
export interface PredictedCell {
  readonly predicted: PredictedState;
  readonly program: Uint8Array;
  readonly covenantId: string | undefined;
}

/** One fixed output of a `TxPlan`. */
export interface OutputPlan {
  /** Human-readable label for errors. */
  readonly label: string;
  readonly value: bigint;
  readonly spk: Uint8Array;
  readonly binding: { readonly authorizingInput: number; readonly covenantId: string } | undefined;
  readonly cell: PredictedCell | undefined;
}

/** The output that receives whatever the inputs leave after the fixed outputs and the fee. */
export interface ResidualOutput {
  readonly label: string;
  readonly spk: Uint8Array;
  readonly binding: OutputPlan['binding'];
  readonly cell: PredictedCell | undefined;
  /** The value may not fall below this (the output is required, e.g. a payout). */
  readonly minimum: bigint;
  /** When set and the value would be below it, the output is omitted and its value joins the fee (change only). */
  readonly dropBelow: bigint | undefined;
}

/** A KIP-20 genesis group: outputs whose covenant id derives from one authorizing input. */
export interface GenesisGroup {
  /** The authorizing input's index. */
  readonly authorizingInput: number;
  /** The group's output indices. */
  readonly outputs: readonly number[];
}

/** A declarative transaction: inputs, fixed outputs, a residual, genesis groups and payload. */
export interface TxPlan {
  /** Name used in errors. */
  readonly name: string;
  readonly inputs: readonly InputPlan[];
  readonly outputs: readonly OutputPlan[];
  readonly residual: ResidualOutput | undefined;
  readonly genesisGroups: readonly GenesisGroup[];
  readonly payload: Uint8Array;
  /** Sompi added on top of the exact minimum fee. */
  readonly feeMargin: bigint;
  /** A deliberate priority fee, sompi, added to the fee and to the fee ceiling. */
  readonly priorityFee?: bigint;
  /** Sompi per gram of the binding mass (default and minimum 100, the node's floor; `GET /fees` may ask for more, up to `FEERATE_MAX_SOMPI_PER_GRAM`). */
  readonly feerate?: bigint;
  /** The transaction's lock time (default 0): a DAA score below 500,000,000,000. */
  readonly lockTime?: bigint;
}

/** An output of an assembled transaction. */
export interface BuiltOutput {
  readonly index: number;
  readonly label: string;
  readonly value: bigint;
  readonly spk: Uint8Array;
  readonly binding: { readonly authorizingInput: number; readonly covenantId: string } | undefined;
  readonly cell: PredictedCell | undefined;
}

/** A genesis group's derived covenant id and its first output. */
export interface DerivedGenesis {
  readonly group: GenesisGroup;
  readonly covenantId: string;
  readonly outpoint: Outpoint;
}

/**
 * A finalized SDK transaction with its plan, as `assemble` produces it.
 */
export interface AssembledTx {
  readonly plan: TxPlan;
  readonly tx: SdkTransaction;
  /** Finalized txid; unchanged by signing and budget patches. */
  readonly txid: string;
  readonly fee: bigint;
  readonly masses: Masses;
  readonly outputs: readonly BuiltOutput[];
  /** Residual value actually paid, 0 when dropped into the fee. */
  readonly residualValue: bigint;
  readonly inputsToSign: readonly { readonly index: number; readonly slot: SignatureSlot }[];
  readonly genesis: readonly DerivedGenesis[];
  /** Compute budgets as set on the transaction, per input. */
  readonly budgets: readonly number[];
}

/** The inputs cannot cover the fixed outputs and the fee while leaving the required residual (a payout or a merged cell) its minimum. */
export class ResidualBelowMinimum extends Error {
  readonly residual: bigint;
  readonly minimum: bigint;
  constructor(tx: string, label: string, residual: bigint, minimum: bigint) {
    super(`${tx}: residual output "${label}" would be ${residual} sompi, below its minimum ${minimum}`);
    this.name = 'ResidualBelowMinimum';
    this.residual = residual;
    this.minimum = minimum;
  }
}

/** Lowest change value kept; below it the change goes to the fee (its storage term would cost more than it is worth). */
export const MIN_CHANGE = 10_000_000n; // 0.1 KAS

/** The mass model's view of a plan with the given residual value (undefined: no residual output). */
export function shapeOf(plan: TxPlan, residualValue: bigint | undefined): TxShape {
  // A genesis group's member carries the binding `populateGenesisCovenants` writes, whether or not the plan predicts its cell.
  const genesis = new Set(plan.genesisGroups.flatMap((g) => g.outputs));
  const outputs = plan.outputs.map((o, i) => ({ value: o.value, spkLength: o.spk.length, hasCovenant: o.binding !== undefined || o.cell !== undefined || genesis.has(i) }));
  if (plan.residual && residualValue !== undefined && residualValue > 0n) {
    outputs.push({ value: residualValue, spkLength: plan.residual.spk.length, hasCovenant: plan.residual.binding !== undefined || plan.residual.cell !== undefined });
  }
  return {
    inputs: plan.inputs.map((i) => ({ sigScriptLength: i.sigscript.length, computeBudget: i.budget, amount: i.amount, spkLength: i.spk.length, hasCovenant: i.covenantId !== undefined })),
    outputs,
    payloadLength: plan.payload.length,
  };
}

/** The fee and residual value of a plan without building an SDK transaction. */
export function estimate(plan: TxPlan): { fee: bigint; residualValue: bigint; masses: Masses } {
  lockTimeOf(plan);
  const feerate = feerateOf(plan);
  const totalIn = plan.inputs.reduce((a, i) => a + i.amount, 0n);
  const fixedOut = plan.outputs.reduce((a, o) => a + o.value, 0n);
  let fee = 0n;
  let residualValue = 0n;
  let m: Masses | undefined;
  for (let pass = 0; pass < 10; pass++) {
    let residual = totalIn - fixedOut - fee;
    if (plan.residual === undefined) {
      if (residual < 0n) throw new Error(`${plan.name}: inputs ${totalIn} do not cover outputs ${fixedOut} + fee ${fee}`);
      residualValue = 0n;
    } else if (plan.residual.dropBelow !== undefined && residual < plan.residual.dropBelow) {
      residualValue = 0n;
      residual = 0n;
    } else {
      if (residual < plan.residual.minimum) throw new ResidualBelowMinimum(plan.name, plan.residual.label, residual, plan.residual.minimum);
      residualValue = residual;
    }
    m = masses(shapeOf(plan, residualValue));
    const wanted = BigInt(m.max) * feerate + plan.feeMargin + (plan.priorityFee ?? 0n);
    if (plan.residual === undefined) {
      // No residual: the whole surplus is the fee, which must at least cover the minimum.
      const surplus = totalIn - fixedOut;
      if (surplus < wanted) throw new Error(`${plan.name}: surplus ${surplus} is below the minimum fee ${wanted}`);
      fee = surplus;
      break;
    }
    if (residualValue === 0n) {
      // Residual dropped: whatever is left is the fee.
      fee = totalIn - fixedOut;
      if (fee < wanted) throw new Error(`${plan.name}: residual dropped but the remaining ${fee} sompi is below the minimum fee ${wanted}`);
      break;
    }
    if (wanted === fee) break;
    fee = wanted;
  }
  if (!m) throw new Error('unreachable');
  assertMinable(m);
  // Defence in depth: whatever the feerate, the margin or a dropped change did, the fee stays under the ceiling.
  if (fee > feeCeiling(m.minFee) + (plan.priorityFee ?? 0n)) throw new FeeAboveCeiling(plan.name, fee, m.minFee);
  for (const o of plan.outputs) assertOutputFloor(plan.name, o.label, o.value, o.binding !== undefined || o.cell !== undefined);
  if (residualValue > 0n && plan.residual) assertOutputFloor(plan.name, plan.residual.label, residualValue, plan.residual.binding !== undefined || plan.residual.cell !== undefined);
  return { fee, residualValue, masses: m };
}

/** The plan's feerate in sompi per gram: never below the node's floor, refused (`FeerateOutOfRange`) above the cap. */
export function feerateOf(plan: TxPlan): bigint {
  const f = plan.feerate ?? FEERATE_SOMPI_PER_GRAM;
  if (f < FEERATE_SOMPI_PER_GRAM) throw new Error(`${plan.name}: feerate ${f} is below the node's floor of ${FEERATE_SOMPI_PER_GRAM} sompi per gram`);
  return boundedFeerate(f, plan.name);
}

function assertOutputFloor(tx: string, label: string, value: bigint, covenant: boolean): void {
  const floor = covenant ? COVENANT_OUTPUT_FLOOR : P2PK_OUTPUT_FLOOR;
  if (value < floor) throw new Error(`${tx}: output "${label}" of ${value} sompi is below the ${covenant ? 'covenant' : 'P2PK'} output floor ${floor} (unminable)`);
}

/** Build the SDK transaction for a plan: fee fixed point, bindings, genesis ids, `finalize()`, txid self-check. */
export function assemble(plan: TxPlan): AssembledTx {
  const k = sdk();
  const { fee, residualValue, masses: m } = estimate(plan);

  // The SDK accepts a plain UTXO entry object here; its typings name the wrapper class.
  const sdkInputs: SdkTransactionInputInit[] = plan.inputs.map((i) => ({
    previousOutpoint: { transactionId: i.outpoint.txid, index: i.outpoint.index },
    signatureScript: toHex(i.sigscript),
    sequence: sequenceOf(plan.name, i),
    sigOpCount: 0,
    computeBudget: i.budget,
    utxo: {
      outpoint: { transactionId: i.outpoint.txid, index: i.outpoint.index },
      amount: i.amount,
      scriptPublicKey: new k.ScriptPublicKey(0, toHex(i.spk)),
      blockDaaScore: i.daaScore,
      isCoinbase: false,
    } as unknown as SdkUtxoEntryReference,
  }));
  const outputs: BuiltOutput[] = plan.outputs.map((o, index) => ({ index, label: o.label, value: o.value, spk: o.spk, binding: o.binding, cell: o.cell }));
  if (plan.residual && residualValue > 0n) {
    outputs.push({ index: outputs.length, label: plan.residual.label, value: residualValue, spk: plan.residual.spk, binding: plan.residual.binding, cell: plan.residual.cell });
  }
  const sdkOutputs = outputs.map((o) => new k.TransactionOutput(o.value, new k.ScriptPublicKey(0, toHex(o.spk))));

  const tx = new k.Transaction({
    version: 1,
    inputs: sdkInputs,
    outputs: sdkOutputs,
    lockTime: lockTimeOf(plan),
    subnetworkId: NATIVE_SUBNETWORK_ID,
    gas: 0n,
    payload: toHex(plan.payload),
  });
  if (plan.genesisGroups.length > 0) tx.populateGenesisCovenants(plan.genesisGroups.map((g) => new k.GenesisCovenantGroup(g.authorizingInput, [...g.outputs])));
  const outs = tx.outputs;
  outputs.forEach((o, i) => {
    if (o.binding) outs[i]!.covenant = new k.CovenantBinding(o.binding.authorizingInput, new k.Hash(o.binding.covenantId));
  });
  tx.outputs = outs;
  tx.finalize();

  // Genesis ids: SDK binding == own KIP-20 recomputation.
  const genesis: DerivedGenesis[] = plan.genesisGroups.map((g) => {
    const auth = plan.inputs[g.authorizingInput];
    if (!auth) throw new Error(`${plan.name}: genesis group names input ${g.authorizingInput}, which does not exist`);
    const own = covenantIdKip20(auth.outpoint.txid, auth.outpoint.index, g.outputs.map((i) => ({ index: i, value: outputs[i]!.value, scriptVersion: 0, script: outputs[i]!.spk })));
    for (const i of g.outputs) {
      const bound = tx.outputs[i]?.covenant;
      if (!bound || bound.covenantId.toString() !== own || bound.authorizingInput !== g.authorizingInput) {
        throw new Error(`${plan.name}: genesis output ${i} bound to ${bound?.covenantId.toString()} (auth ${bound?.authorizingInput}), expected ${own} (auth ${g.authorizingInput})`);
      }
    }
    return { group: g, covenantId: own, outpoint: auth.outpoint };
  });
  const finalOutputs = outputs.map((o) => {
    const bound = tx.outputs[o.index]!.covenant;
    const binding = bound ? { authorizingInput: bound.authorizingInput, covenantId: bound.covenantId.toString() } : undefined;
    const cell = o.cell && o.cell.covenantId === undefined && binding ? { ...o.cell, covenantId: binding.covenantId } : o.cell;
    return { ...o, binding, cell };
  });

  // Our KIP-24 txid must equal the SDK's.
  const own = txidV1(plainTxFromSdk(tx)).txid;
  if (own !== tx.id) throw new Error(`${plan.name}: KIP-24 txid ${own} != SDK txid ${tx.id}`);

  const inputsToSign = plan.inputs.flatMap((i, index) => (i.signature ? [{ index, slot: i.signature }] : []));
  return { plan, tx, txid: tx.id, fee, masses: m, outputs: finalOutputs, residualValue, inputsToSign, genesis, budgets: plan.inputs.map((i) => i.budget) };
}

/** The largest lock time a plan may carry: a DAA score (timestamps start at 500,000,000,000). */
export const MAX_LOCK_TIME_DAA = 499_999_999_999n;
/** A plan's lock time: 0 unless set; a DAA score in `0 .. MAX_LOCK_TIME_DAA`, anything else is refused. */
export function lockTimeOf(plan: TxPlan): bigint {
  const t = plan.lockTime ?? 0n;
  if (typeof t !== 'bigint' || t < 0n || t > MAX_LOCK_TIME_DAA) throw new Error(`${plan.name}: lock time ${String(t)} is not a DAA score in 0..${MAX_LOCK_TIME_DAA}`);
  return t;
}

/** An input's sequence: 0 unless the plan sets one; refused outside `0 .. MAX_INPUT_SEQUENCE`. */
export function sequenceOf(tx: string, input: InputPlan): bigint {
  const s = input.sequence ?? 0n;
  if (typeof s !== 'bigint' || s < 0n || s > MAX_INPUT_SEQUENCE) throw new Error(`${tx}: input "${input.label}" sequence ${String(s)} is outside 0..${MAX_INPUT_SEQUENCE}`);
  return s;
}

/** Splice a 65-byte signature into one input's sigscript slot. */
export function applySignature(built: AssembledTx, index: number, sig65: Uint8Array): void {
  const req = built.inputsToSign.find((s) => s.index === index);
  if (!req) throw new Error(`input ${index} has no signature slot`);
  const ins = built.tx.inputs;
  const current = ins[index]!.signatureScript ?? '';
  const bytes = spliceSignature(hexToBytes(current), req.slot.offset, sig65);
  ins[index]!.signatureScript = toHex(bytes);
  built.tx.inputs = ins;
}

/**
 * Sign every slot with a local key (`SIGHASH_ALL` over the v1 sighash, as the
 * SDK's `createInputSignature` computes it for P2PK and P2SH inputs alike).
 * `keyFor` returns the key for a slot or undefined to leave it for a wallet.
 */
export function signWithKeys(built: AssembledTx, keyFor: (slot: SignatureSlot, index: number) => SdkPrivateKey | undefined): number[] {
  const k = sdk();
  const signed: number[] = [];
  for (const { index, slot } of built.inputsToSign) {
    const key = keyFor(slot, index);
    if (!key) continue;
    const type = slot.sighashType === 0x81 ? k.SighashType.AllAnyOneCanPay : k.SighashType.All;
    applySignature(built, index, signatureFromP2pkSigScript(k.createInputSignature(built.tx, index, key, type)));
    signed.push(index);
  }
  if (plainTxFromSdk(built.tx).inputs.length !== built.plan.inputs.length) throw new Error('input count changed while signing');
  if (built.tx.id !== built.txid) throw new Error(`txid changed while signing: ${built.tx.id} != ${built.txid}`);
  return signed;
}

/** True when every signature slot holds a non-zero signature. */
export function isFullySigned(built: AssembledTx): boolean {
  const ins = built.tx.inputs;
  return built.inputsToSign.every(({ index, slot }) => {
    const bytes = hexToBytes(ins[index]!.signatureScript ?? '');
    return bytes.subarray(slot.offset, slot.offset + SCHNORR_SIG_LENGTH).some((b) => b !== 0);
  });
}

/** The SDK-independent form of an assembled transaction. */
export function plainTx(built: AssembledTx): PlainTx {
  return plainTxFromSdk(built.tx);
}

/** P2PK script bytes of an address. */
export function p2pkScript(address: string): Uint8Array {
  return hexToBytes(sdk().payToAddressScript(address).script);
}

/** Bytes of an even-length hex string (no validation; use the codec's `fromHex` for untrusted input). */
export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Plain funding input plan (P2PK Schnorr, budget from the table). */
export function fundingInput(utxo: FundingUtxo, label: string, budget: number, placeholder: Uint8Array): InputPlan {
  return {
    label,
    outpoint: utxo.outpoint,
    amount: utxo.amount,
    spk: utxo.spk,
    daaScore: utxo.daaScore,
    covenantId: undefined,
    budget,
    sigscript: placeholder,
    signature: { kind: 'p2pk', offset: 1, signer: utxo.address, sighashType: 1 },
  };
}
