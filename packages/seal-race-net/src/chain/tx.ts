/**
 * A small transaction model for the game's own transactions (deposit, record, withdraw, reclaim, refundExpired),
 * built without the Kaspa SDK: the KIP-24 txid (`@kasseal/codec`), the v1 signature hash and the consensus mass model
 * (Kasseal's `sighash.ts` and `mass.ts`, by path). Version 1, native subnetwork, gas 0, sigOpCount 0, no covenant
 * bindings (RaceDeposit outputs are never bound). The test suite checks txids, masses and fees against
 * `@kasseal/txbuilder`'s builders of the same transactions.
 *
 * Wire form (`ChainTxWire`, client → server in `chainTx`): compact JSON, bigints as decimal strings, bytes as hex.
 */
import { NATIVE_SUBNETWORK_ID, concat, fromHex, toHex, txidV1, type PlainTx } from '@kasseal/codec';
import { FEERATE_MAX_SOMPI_PER_GRAM, FEERATE_SOMPI_PER_GRAM, masses, sighash, SIGHASH_ALL, type Masses, type SighashTx } from './deps.ts';

export interface Outpoint {
  readonly txid: string;
  readonly index: number;
}

export interface TxIn {
  readonly outpoint: Outpoint;
  /** The spent output's value and script (version 0), needed for the signature hash and the mass. */
  readonly amount: bigint;
  readonly spk: Uint8Array;
  readonly sigScript: Uint8Array;
  /** Compute budget, units of 100 g. */
  readonly budget: number;
  readonly sequence: bigint;
}

export interface TxOut {
  readonly value: bigint;
  /** Version 0 script. */
  readonly spk: Uint8Array;
}

export interface ChainTx {
  readonly inputs: readonly TxIn[];
  readonly outputs: readonly TxOut[];
  readonly lockTime: bigint;
  readonly payload: Uint8Array;
  /**
   * The lane (KIP-21 subnetwork ID, 20 bytes hex); undefined = the native subnetwork. Move and chat records may carry
   * the Seal Race lane behind its switch. UNVERIFIED: the lane rules (version-1 only, the ID
   * format, the gas field, payload limits, purging) are settled on testnet-10 before any lane transaction is sent.
   */
  readonly subnetworkId?: string;
  /** Gas of a lane transaction (0 for native; a lane's gas rule is unverified: stubbed at 0). */
  readonly gas?: bigint;
}

/** The native subnetwork. */
export const NATIVE_LANE = NATIVE_SUBNETWORK_ID;
/** Is this a valid lane id (20 bytes hex, not native)? Format only; whether a node takes it is unverified. */
export function isLaneId(id: string): boolean {
  return /^[0-9a-f]{40}$/.test(id) && id !== NATIVE_SUBNETWORK_ID;
}
const laneOf = (tx: ChainTx): string => tx.subnetworkId ?? NATIVE_SUBNETWORK_ID;

/** A transaction this module refuses to read or price. */
export class ChainTxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChainTxError';
  }
}

export function plainOf(tx: ChainTx): PlainTx {
  return {
    version: 1,
    inputs: tx.inputs.map((i) => ({ transactionId: i.outpoint.txid, index: i.outpoint.index, sequence: i.sequence, signatureScript: toHex(i.sigScript), computeBudget: i.budget })),
    outputs: tx.outputs.map((o) => ({ value: o.value, scriptVersion: 0, script: toHex(o.spk), covenant: null })),
    lockTime: tx.lockTime,
    subnetworkId: laneOf(tx),
    gas: tx.gas ?? 0n,
    payload: toHex(tx.payload),
  };
}

/** KIP-24 txid (signatures and budgets do not move it). */
export function txidOf(tx: ChainTx): string {
  return txidV1(plainOf(tx)).txid;
}

const spkHex = (spk: Uint8Array): string => `0000${toHex(spk)}`;

function sighashTx(tx: ChainTx): SighashTx {
  return {
    version: 1,
    inputs: tx.inputs.map((i) => ({ transactionId: i.outpoint.txid, index: i.outpoint.index, sequence: i.sequence, sigOpCount: 0, utxo: { amount: i.amount, scriptPublicKey: spkHex(i.spk) } })),
    outputs: tx.outputs.map((o) => ({ value: o.value, scriptPublicKey: spkHex(o.spk), covenant: null })),
    lockTime: tx.lockTime,
    subnetworkId: laneOf(tx),
    gas: tx.gas ?? 0n,
    payload: toHex(tx.payload),
  };
}

/** The v1 signature hash of input `index` (32 bytes). */
export function sighashOf(tx: ChainTx, index: number, hashType = SIGHASH_ALL): Uint8Array {
  return fromHex(sighash(sighashTx(tx), index, hashType));
}

/** Consensus masses of the transaction (signature slots counted at their final 65-byte size). */
export function massesOf(tx: ChainTx): Masses {
  return masses({
    inputs: tx.inputs.map((i) => ({ sigScriptLength: i.sigScript.length, computeBudget: i.budget, amount: i.amount, spkLength: i.spk.length, hasCovenant: false })),
    outputs: tx.outputs.map((o) => ({ value: o.value, spkLength: o.spk.length, hasCovenant: false })),
    payloadLength: tx.payload.length,
  });
}

export function feeOf(tx: ChainTx): bigint {
  return tx.inputs.reduce((a, i) => a + i.amount, 0n) - tx.outputs.reduce((a, o) => a + o.value, 0n);
}

/** The feerate to price with: the node's floor unless given, refused outside the floor..20× range. */
export function feerateOr(f: bigint | undefined): bigint {
  const r = f ?? FEERATE_SOMPI_PER_GRAM;
  if (r < FEERATE_SOMPI_PER_GRAM || r > FEERATE_MAX_SOMPI_PER_GRAM) throw new ChainTxError(`feerate ${r} outside ${FEERATE_SOMPI_PER_GRAM}..${FEERATE_MAX_SOMPI_PER_GRAM}`);
  return r;
}

/**
 * The exact minimum fee of a transaction whose last output takes the rest (a fixed point, as Kasseal's assembler):
 * `make(fee)` returns the transaction with that fee; the loop stops when the fee covers the masses of its own result.
 */
export function settleFee(make: (fee: bigint) => ChainTx, feerate: bigint): { tx: ChainTx; fee: bigint; masses: Masses } {
  let fee = 0n;
  for (let pass = 0; pass < 10; pass++) {
    const tx = make(fee);
    const m = massesOf(tx);
    const want = BigInt(m.max) * feerate;
    if (want === fee) return { tx, fee, masses: m };
    fee = want;
  }
  throw new ChainTxError('fee did not settle');
}

/** Replace one input's signature script (immutably). */
export function withSigScript(tx: ChainTx, index: number, sigScript: Uint8Array): ChainTx {
  const inputs = tx.inputs.slice();
  const i = inputs[index];
  if (!i) throw new ChainTxError(`no input ${index}`);
  inputs[index] = { ...i, sigScript };
  return { ...tx, inputs };
}

// ---------------------------------------------------------------- wire forms

/**
 * JSON-safe transaction (client → server `chainTx.tx`, also the saved form in the tab). Inputs:
 * `[txid, index, amount, spkHex, sigScriptHex, budget, sequence]`; outputs: `[value, spkHex]`.
 */
export interface ChainTxWire {
  i: [string, number, string, string, string, number, string][];
  o: [string, string][];
  lt: string;
  p: string;
  /** Lane id (absent = native). */
  sn?: string;
  /** Gas (absent = 0). */
  g?: string;
}

export function toWire(tx: ChainTx): ChainTxWire {
  return {
    i: tx.inputs.map((i) => [i.outpoint.txid, i.outpoint.index, i.amount.toString(), toHex(i.spk), toHex(i.sigScript), i.budget, i.sequence.toString()]),
    o: tx.outputs.map((o) => [o.value.toString(), toHex(o.spk)]),
    lt: tx.lockTime.toString(),
    p: toHex(tx.payload),
    ...(tx.subnetworkId !== undefined && tx.subnetworkId !== NATIVE_SUBNETWORK_ID ? { sn: tx.subnetworkId } : {}),
    ...(tx.gas !== undefined && tx.gas !== 0n ? { g: tx.gas.toString() } : {}),
  };
}

const HEX = /^(?:[0-9a-f]{2})*$/;
const DEC = /^(?:0|[1-9][0-9]{0,19})$/;
/** Bounds of a wire transaction the server reads at all (a record is ~900 B; the frame cap is 4,096 B). */
export const WIRE_MAX_INPUTS = 4;
export const WIRE_MAX_OUTPUTS = 4;
export const WIRE_MAX_SIGSCRIPT = 700;
export const WIRE_MAX_PAYLOAD = 600;

/** Parse a wire transaction; throws `ChainTxError` on anything malformed. */
export function fromWire(w: unknown): ChainTx {
  const o = w as Partial<ChainTxWire> | null;
  if (typeof o !== 'object' || o === null || !Array.isArray(o.i) || !Array.isArray(o.o) || typeof o.lt !== 'string' || typeof o.p !== 'string') throw new ChainTxError('not a transaction');
  if (o.i.length === 0 || o.i.length > WIRE_MAX_INPUTS || o.o.length === 0 || o.o.length > WIRE_MAX_OUTPUTS) throw new ChainTxError('input or output count');
  const big = (s: unknown, what: string): bigint => {
    if (typeof s !== 'string' || !DEC.test(s)) throw new ChainTxError(`${what}: decimal`);
    const v = BigInt(s);
    if (v >= 1n << 64n) throw new ChainTxError(`${what}: u64`);
    return v;
  };
  const hex = (s: unknown, what: string, max: number, len?: number): Uint8Array => {
    if (typeof s !== 'string' || !HEX.test(s) || s.length > 2 * max) throw new ChainTxError(`${what}: hex`);
    if (len !== undefined && s.length !== 2 * len) throw new ChainTxError(`${what}: ${len} bytes`);
    return fromHex(s);
  };
  const inputs: TxIn[] = o.i.map((r, k) => {
    if (!Array.isArray(r) || r.length !== 7) throw new ChainTxError(`input ${k}`);
    const [txid, index, amount, spk, sig, budget, seq] = r as unknown[];
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 0xffff) throw new ChainTxError(`input ${k} index`);
    if (typeof budget !== 'number' || !Number.isInteger(budget) || budget < 0 || budget > 0xffff) throw new ChainTxError(`input ${k} budget`);
    return {
      outpoint: { txid: toHex(hex(txid, `input ${k} txid`, 32, 32)), index }, amount: big(amount, `input ${k} amount`), spk: hex(spk, `input ${k} spk`, 64),
      sigScript: hex(sig, `input ${k} sigScript`, WIRE_MAX_SIGSCRIPT), budget, sequence: big(seq, `input ${k} sequence`),
    };
  });
  const outputs: TxOut[] = o.o.map((r, k) => {
    if (!Array.isArray(r) || r.length !== 2) throw new ChainTxError(`output ${k}`);
    return { value: big(r[0], `output ${k} value`), spk: hex(r[1], `output ${k} spk`, 64) };
  });
  const tx: ChainTx = { inputs, outputs, lockTime: big(o.lt, 'lockTime'), payload: hex(o.p, 'payload', WIRE_MAX_PAYLOAD) };
  const lane = o.sn === undefined ? undefined : typeof o.sn === 'string' && isLaneId(o.sn) ? o.sn : (() => { throw new ChainTxError('lane id'); })();
  const gas = o.g === undefined ? undefined : big(o.g, 'gas');
  return { ...tx, ...(lane !== undefined ? { subnetworkId: lane } : {}), ...(gas !== undefined ? { gas } : {}) };
}

/**
 * The transaction as rusty-kaspa's wRPC JSON `submitTransaction` takes it (`RpcTransaction`, camelCase). The shape of
 * the JSON encoding was checked on testnet-10 (rusty-kaspa 2.1.0): u64 as numbers, `scriptPublicKey
 * {version, script}`, `computeBudget`, and a `mass` field (0) the decoder requires. The single place to change.
 */
export function toRpcTransaction(tx: ChainTx): Record<string, unknown> {
  return {
    version: 1,
    inputs: tx.inputs.map((i) => ({
      previousOutpoint: { transactionId: i.outpoint.txid, index: i.outpoint.index },
      signatureScript: toHex(i.sigScript), sequence: Number(i.sequence), sigOpCount: 0, computeBudget: i.budget,
    })),
    outputs: tx.outputs.map((o) => ({ value: Number(o.value), scriptPublicKey: { version: 0, script: toHex(o.spk) } })),
    lockTime: Number(tx.lockTime),
    subnetworkId: laneOf(tx),
    gas: Number(tx.gas ?? 0n),
    payload: toHex(tx.payload),
    // required by kaspad 2.1.0's JSON decoder: without it every submit is "request deserialization error"
    // (testnet-10); 0 lets the node compute the mass itself
    mass: 0,
  };
}

export { concat };
