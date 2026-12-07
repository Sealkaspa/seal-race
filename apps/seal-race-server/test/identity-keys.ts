/**
 * Test-only BIP-340 signing (bigint, deterministic aux) so the identity tests can sign Kaspa messages the way a
 * wallet does: Schnorr over rusty-kaspa's PersonalMessageSigningHash (`personalMessageHash` from Kasseal's codec).
 * Every signature made here is checked by the production verifier, so a mistake here fails the tests, never passes
 * them. Keys are throwaway numbers; nothing here touches a network.
 */
import { createHash } from 'node:crypto';
import { personalMessageHash } from '../../../packages/codec/src/verified.ts';
import { encodeAddress } from '../../../packages/txbuilder/src/wallet/address.ts';

const P = 2n ** 256n - 2n ** 32n - 977n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G: [bigint, bigint] = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
];
type Pt = [bigint, bigint] | null;
const mod = (a: bigint, m = P): bigint => ((a % m) + m) % m;
function pow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}
function add(a: Pt, b: Pt): Pt {
  if (a === null) return b;
  if (b === null) return a;
  if (a[0] === b[0] && mod(a[1] + b[1]) === 0n) return null;
  const l = a[0] === b[0] ? mod(3n * a[0] * a[0] * pow(2n * a[1], P - 2n, P)) : mod((b[1] - a[1]) * pow(b[0] - a[0], P - 2n, P));
  const x = mod(l * l - a[0] - b[0]);
  return [x, mod(l * (a[0] - x) - a[1])];
}
function mul(p: Pt, k: bigint): Pt {
  let r: Pt = null;
  let q = p;
  while (k > 0n) {
    if (k & 1n) r = add(r, q);
    q = add(q, q);
    k >>= 1n;
  }
  return r;
}
const be32 = (n: bigint): Buffer => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const big = (b: Uint8Array): bigint => BigInt(`0x${Buffer.from(b).toString('hex')}`);
function tagged(tag: string, ...parts: Uint8Array[]): Buffer {
  const t = createHash('sha256').update(tag).digest();
  const h = createHash('sha256').update(t).update(t);
  for (const p of parts) h.update(p);
  return h.digest();
}

export interface TestKey {
  priv: bigint;
  xonly: Buffer;
  address: string;
}

export function testKey(seed: number, prefix = 'kaspatest'): TestKey {
  const priv = mod(big(createHash('sha256').update(`seal-race identity test key ${seed}`).digest()), N - 1n) + 1n;
  const pt = mul(G, priv)!;
  const xonly = be32(pt[0]);
  return { priv, xonly, address: encodeAddress(prefix, 0, xonly) };
}

/** BIP-340 signature (hex) of a Kaspa personal message. */
export function signKaspaMessage(k: TestKey, message: string): string {
  const m = personalMessageHash(message);
  const pt = mul(G, k.priv)!;
  const d = pt[1] % 2n === 0n ? k.priv : N - k.priv;
  const aux = Buffer.alloc(32, 7);
  const t = be32(d ^ big(tagged('BIP0340/aux', aux)));
  const k0 = mod(big(tagged('BIP0340/nonce', t, k.xonly, m)), N);
  const R = mul(G, k0)!;
  const kk = R[1] % 2n === 0n ? k0 : N - k0;
  const e = mod(big(tagged('BIP0340/challenge', be32(R[0]), k.xonly, m)), N);
  return Buffer.concat([be32(R[0]), be32(mod(kk + e * d, N))]).toString('hex');
}
