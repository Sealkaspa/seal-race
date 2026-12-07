/**
 * Signing for a session key (the tab's key for one deposit) and for a local P2PK key (the sponsor wallet on the game
 * server). BIP-340 Schnorr from `@noble/curves` (no WASM), over the v1 signature hash, SIGHASH_ALL only: the
 * contract refuses any other hash type. A signature is spliced into the 65-byte slot at offset 1 of the input's
 * sigscript; the txid does not move (KIP-24 excludes sigscripts).
 *
 * Keys are plain 32-byte secrets. Where they live is the caller's business: the tab keeps the session key in
 * localStorage per network and address (the client's `chain/session.ts`), the server reads the sponsor key from a file.
 */
import { schnorr } from '@noble/curves/secp256k1';
import { bytesEqual, concat, toHex } from '@kasseal/codec';
import { SIGHASH_ALL } from './deps.ts';
import { SIG_SLOT_OFFSET } from './shapes.ts';
import { sighashOf, withSigScript, type ChainTx } from './tx.ts';

/** A fresh random secret key (Web Crypto / Node crypto through noble). */
export function newSecretKey(): Uint8Array {
  return schnorr.utils.randomPrivateKey();
}

/** The x-only public key of a secret key (32 bytes). */
export function xOnlyPublicKey(secret: Uint8Array): Uint8Array {
  return schnorr.getPublicKey(secret);
}

/** 16 random bytes: a deposit id, or a room salt. */
export function randomBytes16(): Uint8Array {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return b;
}

/**
 * Sign input `index` with `secret` (SIGHASH_ALL) and splice the signature into its slot. `aux` is BIP-340's auxiliary
 * randomness (random by default; fixed only in test vectors). Refuses when the input has no slot or `secret` is not
 * the key the caller says it is (`expectPk`).
 */
export function signInput(tx: ChainTx, index: number, secret: Uint8Array, expectPk?: Uint8Array, aux?: Uint8Array): ChainTx {
  const input = tx.inputs[index];
  if (!input) throw new Error(`no input ${index}`);
  const sig = input.sigScript;
  if (sig.length < SIG_SLOT_OFFSET + 65 || sig[0] !== 0x41) throw new Error(`input ${index} has no signature slot`);
  const pk = schnorr.getPublicKey(secret);
  if (expectPk !== undefined && !bytesEqual(pk, expectPk)) throw new Error(`input ${index}: the key does not match the expected public key`);
  const msg = sighashOf(tx, index, SIGHASH_ALL);
  const s64 = schnorr.sign(msg, secret, aux);
  const next = concat(sig.subarray(0, SIG_SLOT_OFFSET), s64, Uint8Array.of(SIGHASH_ALL), sig.subarray(SIG_SLOT_OFFSET + 65));
  return withSigScript(tx, index, next);
}

/** Check input `index`'s spliced signature against `pk` (the relay's optional check; the node checks it anyway). */
export function verifyInput(tx: ChainTx, index: number, pk: Uint8Array): boolean {
  const input = tx.inputs[index];
  if (!input || input.sigScript.length < SIG_SLOT_OFFSET + 65 || input.sigScript[0] !== 0x41) return false;
  const slot = input.sigScript.subarray(SIG_SLOT_OFFSET, SIG_SLOT_OFFSET + 65);
  if (slot[64] !== SIGHASH_ALL) return false;
  try {
    return schnorr.verify(slot.subarray(0, 64), sighashOf(tx, index, SIGHASH_ALL), pk);
  } catch {
    return false;
  }
}

/** True when every signature slot of the transaction is filled (no all-zero 64-byte signature). */
export function isSigned(tx: ChainTx): boolean {
  return tx.inputs.every((i) => i.sigScript[0] !== 0x41 || i.sigScript.length < 66 || i.sigScript.subarray(1, 65).some((b) => b !== 0));
}

export { toHex as keyHex };
