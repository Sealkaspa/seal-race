/** Room codes, player ids and resume tokens: crypto RNG only, never sequential. */
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { CODE_ALPHABET, CODE_LENGTH } from '@kasseal/seal-race-net';

export function newRoomCode(): string {
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return s;
}

export function newPlayerId(): string {
  return randomBytes(6).toString('base64url');
}

export function newToken(): string {
  return randomBytes(24).toString('base64url');
}

/** Race seed: a crypto-random non-negative 31-bit integer. */
export function newSeed(): number {
  return randomInt(0, 0x7fffffff);
}

export function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
