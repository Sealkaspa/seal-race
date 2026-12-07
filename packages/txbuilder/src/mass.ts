/**
 * Mass and fee model of rusty-kaspa v2.1.0, checked exact against the node on
 * accepted and rejected testnet-10 transactions:
 *
 *   bytes      = consensus serialized size
 *   compute    = bytes + 10 * sum_outputs(2 + spk_len) + 100 * sum_inputs(budget)
 *   transient  = 4 * bytes, normalized = ceil(transient / 2)
 *   plurality  p = ceil((63 + spk_len + 32 * has_covenant) / 100)   (2 for P2SH + covenant, 1 for P2PK)
 *   storage    = max(0, sum_outputs C p^2 / v  -  relief),  C = 1e12
 *                relief = relaxed ? sum_inputs C p^2 / v : sum(p_in) * (C / floor(sum(v_in) / sum(p_in)))
 *                relaxed = sum(p_out) == 1 or (|I| <= 2 and (sum(p_in) == 1 or (sum(p_out) == 2 and sum(p_in) == 2)))
 *   fee        = 100 sompi * max(compute, normalized transient, storage)
 *
 * The model works on a plain shape so it can be checked against recorded
 * transactions without the SDK. The Kaspa SDK's mass functions are not used:
 * they ignore `computeBudget` and plurality.
 *
 * Compute budgets are a static table (measured minima + 1, measured in the
 * covenant VM during development), never searched against the live node.
 */

/** Sompi per KAS. */
export const SOMPI_PER_KAS = 100_000_000n;
/** The node's minimum feerate, sompi per gram of mass. */
export const FEERATE_SOMPI_PER_GRAM = 100n;
/**
 * The highest feerate the builder accepts from `GET /fees` (20 times the node's floor). The feerate is the one
 * wire-supplied number the user's SIGHASH_ALL signature binds without any consensus check, so an API answer above
 * this is refused (`FeerateOutOfRange`), never used.
 */
export const FEERATE_MAX_SOMPI_PER_GRAM = 20n * FEERATE_SOMPI_PER_GRAM;
/**
 * No transaction the assembler builds pays more than `max(FEE_CEILING_MULTIPLE * minFee, FEE_CEILING_FLOOR)`: a
 * fee-margin, a dropped change output or a feerate inside the cap can never turn a surplus into miner fee past this
 * (`FeeAboveCeiling`). The multiple is above the feerate cap (20x) plus the largest dropped change (0.1 KAS on a
 * small shape); the floor keeps tiny shapes from refusing a legitimately dropped change.
 */
export const FEE_CEILING_MULTIPLE = 50n;
/** The fee ceiling's floor, sompi (1 KAS). */
export const FEE_CEILING_FLOOR = SOMPI_PER_KAS;
/** KIP-9 storage mass parameter C. */
export const STORAGE_MASS_PARAMETER = 1_000_000_000_000n;
/** Block storage mass limit, grams. */
export const BLOCK_STORAGE_MASS_LIMIT = 500_000;
/** Block compute mass limit, grams. */
export const BLOCK_COMPUTE_MASS_LIMIT = 500_000;
/** Block transient mass limit, grams. */
export const BLOCK_TRANSIENT_MASS_LIMIT = 1_000_000;
/** Below these an output can never be mined (storage mass above the block limit). */
export const P2PK_OUTPUT_FLOOR = STORAGE_MASS_PARAMETER / BigInt(BLOCK_STORAGE_MASS_LIMIT); // 0.02 KAS
/** The least value of a covenant (P2SH + binding) output, sompi. */
export const COVENANT_OUTPUT_FLOOR = (4n * STORAGE_MASS_PARAMETER) / BigInt(BLOCK_STORAGE_MASS_LIMIT); // 0.08 KAS

/** An input as the mass model sees it. */
export interface ShapeInput {
  /** Signature script length, bytes. */
  readonly sigScriptLength: number;
  /** Compute budget, units of 10,000 script units. */
  readonly computeBudget: number;
  /** The spent output's value, sompi. */
  readonly amount: bigint;
  /** The spent output's script public key length, bytes. */
  readonly spkLength: number;
  /** Whether the spent output is covenant-bound. */
  readonly hasCovenant: boolean;
}

/** An output as the mass model sees it. */
export interface ShapeOutput {
  /** Value, sompi. */
  readonly value: bigint;
  /** Script public key length, bytes. */
  readonly spkLength: number;
  /** Whether the output carries a covenant binding. */
  readonly hasCovenant: boolean;
}

/** A transaction as the mass model sees it. */
export interface TxShape {
  readonly inputs: readonly ShapeInput[];
  readonly outputs: readonly ShapeOutput[];
  /** Payload length, bytes. */
  readonly payloadLength: number;
}

/** A transaction's masses, in grams. */
export interface Masses {
  /** Serialized size, bytes. */
  readonly bytes: number;
  /** Compute mass. */
  readonly compute: number;
  /** Transient mass (4 x bytes). */
  readonly transient: number;
  /** `ceil(transient / 2)`. */
  readonly normalizedTransient: number;
  /** KIP-9 storage mass. */
  readonly storage: number;
  /** The largest of compute, normalized transient and storage. */
  readonly max: number;
  /** `100 * max`, sompi. */
  readonly minFee: bigint;
  /** Which bucket binds the fee. */
  readonly binding: 'compute' | 'transient' | 'storage';
}

/** Consensus serialized size of a v1 transaction (`consensus/core/src/mass/mod.rs`). */
export function serializedSize(shape: TxShape): number {
  let size = 2 + 8; // version u16, input count u64
  for (const i of shape.inputs) size += 32 + 4 + 8 + i.sigScriptLength + 8 + 2; // outpoint, sigscript length prefix + bytes, sequence, budget u16
  size += 8; // output count
  for (const o of shape.outputs) size += 8 + 2 + 8 + o.spkLength + (o.hasCovenant ? 2 + 32 : 0); // value, spk version, spk length prefix + bytes, binding
  size += 8 + 20 + 8 + 32 + 8 + shape.payloadLength; // lock time, subnetwork, gas, payload hash, payload length prefix + bytes
  return size;
}

/** Compute mass: serialized size plus 10 per output script byte (plus 2) plus 100 per budget unit. */
export function computeMass(shape: TxShape): number {
  let spk = 0;
  for (const o of shape.outputs) spk += 2 + o.spkLength;
  let budget = 0;
  for (const i of shape.inputs) budget += i.computeBudget;
  return serializedSize(shape) + spk * 10 + budget * 100;
}

/** Transient mass: 4 x the serialized size. */
export const transientMass = (shape: TxShape): number => serializedSize(shape) * 4;

/** KIP-9 UTXO plurality of an output with this script length. */
export function plurality(spkLength: number, hasCovenant: boolean): number {
  return Math.ceil((63 + spkLength + (hasCovenant ? 32 : 0)) / 100);
}

interface Weighted { readonly plurality: bigint; readonly amount: bigint }

/** KIP-9 storage mass with UTXO plurality (`calc_storage_mass`). */
export function storageMass(ins: readonly Weighted[], outs: readonly Weighted[]): bigint {
  const C = STORAGE_MASS_PARAMETER;
  let outsP = 0n;
  let harmOuts = 0n;
  for (const o of outs) {
    if (o.amount <= 0n) throw new Error('storage mass: output value must be positive');
    outsP += o.plurality;
    harmOuts += (C * o.plurality * o.plurality) / o.amount;
  }
  const insP = ins.reduce((a, i) => a + i.plurality, 0n);
  const relaxed = outsP === 1n || (ins.length <= 2 && (insP === 1n || (outsP === 2n && insP === 2n)));
  if (relaxed) {
    const harmIns = ins.reduce((a, i) => a + (C * i.plurality * i.plurality) / i.amount, 0n);
    return harmOuts > harmIns ? harmOuts - harmIns : 0n;
  }
  const sumIns = ins.reduce((a, i) => a + i.amount, 0n);
  let mean = sumIns / insP;
  if (mean < 1n) mean = 1n;
  const arith = insP * (C / mean);
  return harmOuts > arith ? harmOuts - arith : 0n;
}

/** Every mass of `shape` and the minimum fee at `FEERATE_SOMPI_PER_GRAM`. */
export function masses(shape: TxShape): Masses {
  const ins = shape.inputs.map((i) => ({ plurality: BigInt(plurality(i.spkLength, i.hasCovenant)), amount: i.amount }));
  const outs = shape.outputs.map((o) => ({ plurality: BigInt(plurality(o.spkLength, o.hasCovenant)), amount: o.value }));
  const bytes = serializedSize(shape);
  const compute = computeMass(shape);
  const transient = transientMass(shape);
  const normalizedTransient = Math.ceil(transient / 2);
  const storage = Number(storageMass(ins, outs));
  const max = Math.max(compute, normalizedTransient, storage);
  const binding = max === storage && storage >= normalizedTransient && storage >= compute ? 'storage' : max === normalizedTransient ? 'transient' : 'compute';
  return { bytes, compute, transient, normalizedTransient, storage, max, minFee: BigInt(max) * FEERATE_SOMPI_PER_GRAM, binding };
}

/** A feerate outside `[FEERATE_SOMPI_PER_GRAM, FEERATE_MAX_SOMPI_PER_GRAM]` reached a plan: the API's `GET /fees` answer is not used. */
export class FeerateOutOfRange extends Error {
  readonly feerate: bigint;
  readonly min: bigint = FEERATE_SOMPI_PER_GRAM;
  readonly max: bigint = FEERATE_MAX_SOMPI_PER_GRAM;
  constructor(feerate: bigint, where = 'feerate') {
    super(`${where}: ${feerate} sompi per gram is outside the accepted range ${FEERATE_SOMPI_PER_GRAM}..${FEERATE_MAX_SOMPI_PER_GRAM}`);
    this.name = 'FeerateOutOfRange';
    this.feerate = feerate;
  }
}

/** The floor applied, the cap enforced: the feerate a plan may carry, or `FeerateOutOfRange` above the cap. */
export function boundedFeerate(feerate: bigint, where = 'feerate'): bigint {
  if (feerate > FEERATE_MAX_SOMPI_PER_GRAM) throw new FeerateOutOfRange(feerate, where);
  return feerate < FEERATE_SOMPI_PER_GRAM ? FEERATE_SOMPI_PER_GRAM : feerate;
}

/** The feerate clamped into the accepted range, for displays and estimates that must not throw. */
export function clampFeerate(feerate: bigint): bigint {
  if (feerate > FEERATE_MAX_SOMPI_PER_GRAM) return FEERATE_MAX_SOMPI_PER_GRAM;
  return feerate < FEERATE_SOMPI_PER_GRAM ? FEERATE_SOMPI_PER_GRAM : feerate;
}

/** The most a transaction with model minimum fee `minFee` may pay: `max(50 * minFee, 1 KAS)`. */
export function feeCeiling(minFee: bigint): bigint {
  const byMultiple = FEE_CEILING_MULTIPLE * minFee;
  return byMultiple > FEE_CEILING_FLOOR ? byMultiple : FEE_CEILING_FLOOR;
}

/** The assembler's fee fixed point ended above `feeCeiling`: the plan is refused, nothing is built. */
export class FeeAboveCeiling extends Error {
  readonly fee: bigint;
  readonly ceiling: bigint;
  readonly minFee: bigint;
  constructor(tx: string, fee: bigint, minFee: bigint) {
    const ceiling = feeCeiling(minFee);
    super(`${tx}: fee ${fee} sompi is above the ceiling ${ceiling} (model minimum ${minFee}); refused so no surplus can become miner fee`);
    this.name = 'FeeAboveCeiling';
    this.fee = fee;
    this.ceiling = ceiling;
    this.minFee = minFee;
  }
}

/** Throws when a transaction can never be mined: any bucket above its block limit. */
export function assertMinable(m: Masses): void {
  if (m.storage > BLOCK_STORAGE_MASS_LIMIT) throw new Error(`storage mass ${m.storage} exceeds the block limit ${BLOCK_STORAGE_MASS_LIMIT}: an output is below its floor`);
  if (m.compute > BLOCK_COMPUTE_MASS_LIMIT) throw new Error(`compute mass ${m.compute} exceeds the block limit ${BLOCK_COMPUTE_MASS_LIMIT}`);
  if (m.transient > BLOCK_TRANSIENT_MASS_LIMIT) throw new Error(`transient mass ${m.transient} exceeds the block limit ${BLOCK_TRANSIENT_MASS_LIMIT}`);
}

/**
 * Compute budgets of the inputs this package builds, in units of 10,000 script units (100 grams): measured
 * minimum + 1. The Shop's own inputs have their table in `shapes/shop.ts` (`BUDGETS_SHOP`); the race deposit's in
 * `@kasseal/seal-race-net` (`chain/raceDeposit.ts`).
 */
export const BUDGETS = Object.freeze({
  /** P2PK Schnorr funding input (measured 10). */
  p2pk: 11,
});
