/**
 * Kaspa message signatures in pure TypeScript: rusty-kaspa's `PersonalMessageSigningHash` (keyed BLAKE2b-256 of the
 * UTF-8 message) and the BIP-340 Schnorr check the SDK's `verifyMessage` makes. Used for wallet sign-in.
 */
import { blake2b } from './blake2b.ts';
import { schnorrVerify } from './bip340.ts';

const HEX = (n: number): RegExp => new RegExp(`^[0-9a-f]{${n}}$`);

const PERSONAL_MESSAGE_KEY = new TextEncoder().encode('PersonalMessageSigningHash');

/** rusty-kaspa's `PersonalMessageSigningHash` of a message: keyed BLAKE2b-256 of its UTF-8 bytes. */
export function personalMessageHash(message: string): Uint8Array {
  return blake2b(new TextEncoder().encode(message), { key: PERSONAL_MESSAGE_KEY });
}

const bytesOf = (hex: string): Uint8Array => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/** A Kaspa message signature check (the SDK's `verifyMessage`); false on any malformed input. */
export function verifyKaspaMessage(message: string, signatureHex: string, xonlyKeyHex: string): boolean {
  if (!HEX(128).test(signatureHex) || !HEX(64).test(xonlyKeyHex)) return false;
  return schnorrVerify(bytesOf(xonlyKeyHex), personalMessageHash(message), bytesOf(signatureHex));
}
