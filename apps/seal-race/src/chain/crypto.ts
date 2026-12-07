/**
 * Small crypto for the tab's session key (`sign.ts`): BIP-340 Schnorr signing over secp256k1 in
 * plain bigint TypeScript, checked in the tests against the codec's own `schnorrVerify` (the one Kasseal's builders use
 * on every wallet signature). The session key can only ever pay miners (capped) or refund its owner (RaceDeposit), so
 * a pure-TS signer is enough here; the shared chain library may swap in another one without
 * changing a caller.
 *
 * The hashes are the codec's (by path, pure TypeScript, as `identity/kaspa.ts` reuses the address codec).
 */
import { blake2b } from '../../../../packages/codec/src/blake2b.ts';
import { schnorrVerify } from '../../../../packages/codec/src/bip340.ts';
import { sha256 } from '../../../../packages/codec/src/sha256.ts';
import { personalMessageHash } from '../../../../packages/codec/src/verified.ts';

export { blake2b, personalMessageHash, schnorrVerify };

export const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export function fromHex(h: string): Uint8Array {
  if (h.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(h)) throw new Error('bad hex');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

// ------------------------------------------------------------------ secp256k1 (Jacobian, bigint)

const P = 2n ** 256n - 2n ** 32n - 977n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
type Jac = readonly [bigint, bigint, bigint];
const INF: Jac = [0n, 1n, 0n];
const mod = (a: bigint, m = P): bigint => ((a % m) + m) % m;
function pow(b: bigint, e: bigint, m = P): bigint {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}
function dbl([x, y, z]: Jac): Jac {
  if (z === 0n || y === 0n) return INF;
  const s = mod(4n * x * y * y);
  const m = mod(3n * x * x);
  const x3 = mod(m * m - 2n * s);
  return [x3, mod(m * (s - x3) - 8n * y ** 4n), mod(2n * y * z)];
}
function add(a: Jac, b: Jac): Jac {
  if (a[2] === 0n) return b;
  if (b[2] === 0n) return a;
  const z1z1 = mod(a[2] * a[2]);
  const z2z2 = mod(b[2] * b[2]);
  const u1 = mod(a[0] * z2z2);
  const u2 = mod(b[0] * z1z1);
  const s1 = mod(a[1] * b[2] * z2z2);
  const s2 = mod(b[1] * a[2] * z1z1);
  if (u1 === u2) return s1 === s2 ? dbl(a) : INF;
  const h = mod(u2 - u1);
  const r = mod(s2 - s1);
  const hh = mod(h * h);
  const hhh = mod(h * hh);
  const x3 = mod(r * r - hhh - 2n * u1 * hh);
  return [x3, mod(r * (u1 * hh - x3) - s1 * hhh), mod(h * a[2] * b[2])];
}
// fixed-base table for G: 256 doublings precomputed once (a signature is then ~128 additions, a few ms)
let gTable: Jac[] | null = null;
function mulG(k: bigint): Jac {
  if (!gTable) {
    gTable = [];
    let q: Jac = [GX, GY, 1n];
    for (let i = 0; i < 256; i++) { gTable.push(q); q = dbl(q); }
  }
  let r = INF;
  for (let i = 0; k > 0n; i++, k >>= 1n) if (k & 1n) r = add(r, gTable[i]!);
  return r;
}
function affine([x, y, z]: Jac): [bigint, bigint] {
  if (z === 0n) throw new Error('point at infinity');
  const zi = pow(z, P - 2n);
  return [mod(x * zi * zi), mod(y * zi * zi * zi)];
}
const big = (b: Uint8Array): bigint => BigInt(`0x${toHex(b) || '0'}`);
const be32 = (n: bigint): Uint8Array => fromHex(n.toString(16).padStart(64, '0'));
function taggedHash(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const t = sha256(new TextEncoder().encode(tag));
  return sha256(concat(t, t, ...parts));
}

/** A fresh secret key (32 random bytes in [1, n)). */
export function newSecretKey(): Uint8Array {
  for (;;) {
    const k = randomBytes(32);
    const d = big(k);
    if (d > 0n && d < N) return k;
  }
}

/** The BIP-340 x-only public key of a secret key. */
export function xOnlyPublicKey(sk: Uint8Array): Uint8Array {
  const d = big(sk);
  if (d <= 0n || d >= N) throw new Error('bad secret key');
  return be32(affine(mulG(d))[0]);
}

/** BIP-340 signature (64 bytes) of a 32-byte message. `aux`: 32 bytes of fresh randomness (default: random). */
export function schnorrSign(sk: Uint8Array, msg32: Uint8Array, aux: Uint8Array = randomBytes(32)): Uint8Array {
  if (msg32.length !== 32 || aux.length !== 32) throw new Error('bad message');
  let d = big(sk);
  if (d <= 0n || d >= N) throw new Error('bad secret key');
  const [px, py] = affine(mulG(d));
  if (py & 1n) d = N - d;
  const pk = be32(px);
  const a = taggedHash('BIP0340/aux', aux);
  const t = be32(d).map((x, i) => x ^ a[i]!);
  let k = mod(big(taggedHash('BIP0340/nonce', t, pk, msg32)), N);
  if (k === 0n) throw new Error('bad nonce');
  const [rx, ry] = affine(mulG(k));
  if (ry & 1n) k = N - k;
  const r = be32(rx);
  const e = mod(big(taggedHash('BIP0340/challenge', r, pk, msg32)), N);
  return concat(r, be32(mod(k + e * d, N)));
}

/** A Kaspa wallet message signature (the SDK's `signMessage`): BIP-340 over the PersonalMessageSigningHash. */
export function signKaspaMessage(sk: Uint8Array, message: string): string {
  return toHex(schnorrSign(sk, personalMessageHash(message)));
}
