/**
 * Signature-script helpers for the Shop builders (a trimmed copy of the Kasseal transaction builder's sigscript
 * module): minimal pushes, ScriptNum `int` pushes, the zero-filled 65-byte signature slot and its splicing.
 *
 * Signature slots: the builder emits each sigscript with a zero-filled `sig64 || hashtype` slot and records its
 * offset, so the signature (computed over the v1 sighash, which excludes sigscripts) is spliced in afterwards, from a
 * local key or from a wallet's P2PK-style `41 || sig64 || hashtype` response.
 */

import { concat, encodePushMinimal, fromHex, toHex } from '@kasseal/codec';

/** Length of a signature slot: a 64-byte Schnorr signature plus the sighash type byte. */
export const SCHNORR_SIG_LENGTH = 65;
/** A zero-filled signature slot of a P2PK-style signature (`sig64 || hashtype`). */
export const ZERO_SIG65: Uint8Array = new Uint8Array(SCHNORR_SIG_LENGTH);

/** Largest magnitude of an `int` argument (i64). */
const INT_MAX = (1n << 63n) - 1n;

/** Minimal ScriptNum encoding of an `int` argument (rusty-kaspa `ScriptBuilder::add_i64`). */
export function encodeScriptNum(value: bigint): Uint8Array {
  if (value > INT_MAX || value < -INT_MAX) throw new Error(`int argument out of range: ${value}`);
  if (value === 0n) return new Uint8Array(0);
  const negative = value < 0n;
  let magnitude = negative ? -value : value;
  const out: number[] = [];
  while (magnitude > 0n) {
    out.push(Number(magnitude & 0xffn));
    magnitude >>= 8n;
  }
  if ((out[out.length - 1]! & 0x80) !== 0) out.push(negative ? 0x80 : 0x00);
  else if (negative) out[out.length - 1]! |= 0x80;
  return Uint8Array.from(out);
}

/** PushMinimal of a byte string. */
export const pushMinimal = encodePushMinimal;
/** Push of an `int` argument: the minimal push of its minimal ScriptNum. */
export const pushInt = (value: bigint): Uint8Array => encodePushMinimal(encodeScriptNum(value));

/** Overwrite the 65-byte slot at `offset` with `sig65` (`sig64 || hashtype`). Returns a new array. */
export function spliceSignature(sigscript: Uint8Array, offset: number, sig65: Uint8Array): Uint8Array {
  if (sig65.length !== SCHNORR_SIG_LENGTH) throw new Error(`signature must be ${SCHNORR_SIG_LENGTH} bytes, got ${sig65.length}`);
  if (offset < 0 || offset + SCHNORR_SIG_LENGTH > sigscript.length) throw new Error('signature slot outside the sigscript');
  const out = Uint8Array.from(sigscript);
  out.set(sig65, offset);
  return out;
}

/**
 * Strip the push opcode of a P2PK sigscript (`41 || sig64 || hashtype`, what the SDK's `createInputSignature` and
 * wallets return; bytes or hex) to the 65-byte signature.
 */
export function signatureFromP2pkSigScript(sigscript: Uint8Array | string): Uint8Array {
  const p2pkSigScript = typeof sigscript === 'string' ? fromHex(sigscript) : sigscript;
  if (p2pkSigScript.length !== 66 || p2pkSigScript[0] !== 0x41) throw new Error(`unexpected P2PK sigscript layout: ${toHex(p2pkSigScript.subarray(0, 2))} length ${p2pkSigScript.length}`);
  return p2pkSigScript.subarray(1);
}

/** A P2PK sigscript with a zero signature slot (66 bytes); the slot is at offset 1. */
export const P2PK_PLACEHOLDER_SIGSCRIPT: Uint8Array = concat(Uint8Array.of(0x41), ZERO_SIG65);
