/**
 * Integer hashing for the simulation. Everything here is 32-bit integer math
 * (Math.imul, xor, unsigned shifts), so it gives the same bits in every engine.
 */

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const TWO_32 = 4294967296;

/** Feed one byte into an FNV-1a 32-bit state. */
function fnvByte(h: number, byte: number): number {
  return Math.imul(h ^ (byte & 0xff), FNV_PRIME) >>> 0;
}

/**
 * Feed one safe integer into an FNV-1a 32-bit state: low 32 bits then high 32
 * bits, little-endian bytes. Negative values (-1 sentinels) hash by their
 * two's-complement low word and a floor-divided high word, both exact.
 */
export function fnvInt(h: number, x: number): number {
  const lo = x >>> 0;
  const hi = Math.floor(x / TWO_32) | 0;
  h = fnvByte(h, lo);
  h = fnvByte(h, lo >>> 8);
  h = fnvByte(h, lo >>> 16);
  h = fnvByte(h, lo >>> 24);
  h = fnvByte(h, hi);
  h = fnvByte(h, hi >>> 8);
  h = fnvByte(h, hi >>> 16);
  h = fnvByte(h, hi >>> 24);
  return h;
}

export function fnvStart(): number {
  return FNV_OFFSET;
}

/**
 * Hash a few integers to a well-mixed unsigned 32-bit value: FNV-1a over the
 * inputs, then the murmur3 finaliser so that nearby inputs (tick, tick + 1)
 * give unrelated outputs. Used for spawn order, bots and the orphan pick.
 */
export function hashInts(...xs: readonly number[]): number {
  let h = FNV_OFFSET;
  for (const x of xs) h = fnvInt(h, x);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Floor division of integers (b > 0), exact for safe integers. */
export function floorDiv(a: number, b: number): number {
  let q = Math.trunc(a / b);
  if (q * b > a) q -= 1;
  return q;
}
