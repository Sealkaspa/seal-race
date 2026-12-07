/**
 * Play sessions: the Kasseal app's sign-in exchange in its own flavour, the
 * same way the app separates its admin sessions:
 *
 *   POST /play/challenge { address }                               -> { address, message, nonce, expiresMs }
 *   POST /play/session   { address, nonce, expiresMs, signature }  -> { address, token, expiresMs }
 *
 *   message = "kasseal-play/1 <domain> <network> <address> <nonce> <expiresMs>"
 *
 * - `domain` is the host of the page's `Origin` (play.kasseal.com in production), which must be an allowed origin; a
 *   wallet shows it in the prompt, and a signature made for another site never opens a session here.
 * - `nonce` = 16 random bytes + a 16-byte HMAC tag over (domain, network, address, random, expiry): the server keeps
 *   no state between the two calls. A challenge lives 5 minutes; a signed challenge opens one session (a second
 *   exchange is refused as a replay, and even across a restart it yields the very same token, never a longer one).
 * - Only Schnorr P2PK addresses of this network sign in.
 * - The token `kp1.<untilMs>.<sid>.<tag>~<address>` lasts 7 days (the app's choice) and is never valid on app.kasseal.com: the
 *   prefix and the MAC key (derived with the label `play`) both differ.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PLAY_SESSION_PREFIX, PLAY_TOKEN_PREFIX } from '@kasseal/seal-race-net';
import type { PlayChallengeWire, PlaySessionWire } from '@kasseal/seal-race-net';
import { ADDRESS_VERSION_PUBKEY, addressPrefixOf, decodeAddress, verifyKaspaMessage } from './kaspa.ts';

export const CHALLENGE_TTL_MS = 5 * 60_000;
export const SESSION_TTL_MS = 7 * 24 * 3_600_000;

/** A refused request: HTTP status and a short machine code. */
export class IdentityError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function playMessage(domain: string, network: string, address: string, nonce: string, expiresMs: number): string {
  return `${PLAY_SESSION_PREFIX} ${domain} ${network} ${address} ${nonce} ${expiresMs}`;
}

const bad = (detail: string): IdentityError => new IdentityError(400, 'bad-request', detail);

export interface SessionOptions {
  network: string;
  secret: Buffer;
  /** Page origins that may sign in (`https://play.kasseal.com`); empty = localhost origins only (development). */
  allowedOrigins: readonly string[];
  clock?: () => number;
}

export class PlaySessions {
  readonly network: string;
  readonly #prefix: string;
  readonly #key: Buffer;
  readonly #allowed: ReadonlySet<string>;
  readonly #clock: () => number;
  /** Session ids already exchanged, with their challenge's expiry (pruned after it). */
  readonly #used = new Map<string, number>();

  constructor(o: SessionOptions) {
    if (o.secret.length < 32) throw new RangeError('session secret: at least 32 bytes');
    this.network = o.network;
    this.#prefix = addressPrefixOf(o.network);
    this.#key = createHmac('sha256', o.secret).update('play').digest();
    this.#allowed = new Set(o.allowedOrigins);
    this.#clock = o.clock ?? Date.now;
  }

  /** The domain a page signs for: the host of its Origin, if allowed (403 otherwise). */
  domainOf(origin: string | undefined): string {
    if (origin === undefined || origin === '') throw new IdentityError(403, 'origin-required', 'send this from the game page');
    let u: URL;
    try {
      u = new URL(origin);
    } catch {
      throw new IdentityError(403, 'origin', 'origin is not a URL');
    }
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    const ok = this.#allowed.size > 0 ? this.#allowed.has(origin) : local;
    if (!ok || u.host === '') throw new IdentityError(403, 'origin', `origin ${origin} may not sign in here`);
    return u.host.toLowerCase();
  }

  /** A Schnorr P2PK address of this network (400 / 422 otherwise). */
  address(v: unknown): string {
    if (typeof v !== 'string' || v.length > 100) throw bad('address: a Kaspa address');
    let a;
    try {
      a = decodeAddress(v);
    } catch {
      throw bad('address: not a valid Kaspa address');
    }
    if (a.prefix !== this.#prefix) throw bad(`address: a ${this.#prefix}: address`);
    if (a.version !== ADDRESS_VERSION_PUBKEY) throw new IdentityError(422, 'session-key', 'only a Schnorr P2PK account can sign in');
    return v;
  }

  #mac(...parts: readonly (string | number)[]): Buffer {
    return createHmac('sha256', this.#key).update(parts.join('\n')).digest();
  }

  challenge(body: unknown, origin: string | undefined): PlayChallengeWire {
    const address = this.address(objectOf(body)['address']);
    const domain = this.domainOf(origin);
    const expiresMs = this.#clock() + CHALLENGE_TTL_MS;
    const random = randomBytes(16).toString('hex');
    const nonce = random + this.#mac('challenge', domain, this.network, address, random, expiresMs).subarray(0, 16).toString('hex');
    return { address, message: playMessage(domain, this.network, address, nonce, expiresMs), nonce, expiresMs };
  }

  open(body: unknown, origin: string | undefined): PlaySessionWire {
    const o = objectOf(body);
    const address = this.address(o['address']);
    const nonce = o['nonce'];
    if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) throw bad('nonce: the 32-byte nonce of a challenge');
    const expiresMs = o['expiresMs'];
    if (typeof expiresMs !== 'number' || !Number.isSafeInteger(expiresMs) || expiresMs <= 0) throw bad('expiresMs: the expiry of the challenge');
    const signature = o['signature'];
    if (typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature)) throw bad('signature: a 64-byte message signature, lowercase hex');
    const domain = this.domainOf(origin);
    const random = nonce.slice(0, 32);
    if (!timingSafeEqual(Buffer.from(nonce.slice(32), 'hex'), this.#mac('challenge', domain, this.network, address, random, expiresMs).subarray(0, 16))) {
      throw new IdentityError(422, 'session-invalid', 'this challenge was not issued here for this address, site and network');
    }
    const now = this.#clock();
    if (expiresMs <= now) throw new IdentityError(409, 'session-expired', 'the challenge expired; sign in again');
    for (const [k, exp] of this.#used) if (exp <= now) this.#used.delete(k);
    if (this.#used.has(random)) throw new IdentityError(409, 'session-replay', 'this challenge was already used; sign in again');
    const key = Buffer.from(decodeAddress(address).payload).toString('hex');
    if (!verifyKaspaMessage(playMessage(domain, this.network, address, nonce, expiresMs), signature, key)) {
      throw new IdentityError(422, 'session-signature', 'the signature does not verify for this address');
    }
    this.#used.set(random, expiresMs);
    const until = expiresMs + SESSION_TTL_MS;
    return { address, token: `${PLAY_TOKEN_PREFIX}.${until}.${random}.${this.#tag(address, random, until)}~${address}`, expiresMs: until };
  }

  #tag(address: string, sid: string, until: number): string {
    return this.#mac('token', this.network, address, sid, until).toString('hex');
  }

  /** The address a live token (`kp1.<until>.<sid>.<tag>~<address>`) belongs to, or null. */
  holder(token: string | undefined | null): string | null {
    if (typeof token !== 'string' || token.length > 300) return null;
    const m = /^kp1\.(\d{1,16})\.([0-9a-f]{32})\.([0-9a-f]{64})~([a-z0-9:]{20,100})$/.exec(token);
    if (m === null) return null;
    const until = Number(m[1]);
    const address = m[4]!;
    if (until <= this.#clock()) return null;
    const want = Buffer.from(this.#tag(address, m[2]!, until), 'hex');
    return timingSafeEqual(want, Buffer.from(m[3]!, 'hex')) ? address : null;
  }

  /** `Authorization: Bearer <token>` → the address (401 without a live session). */
  require(authorization: string | undefined): string {
    const t = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
    const a = this.holder(t);
    if (a === null) throw new IdentityError(401, 'session-required', 'sign in with your Kaspa wallet');
    return a;
  }
}

function objectOf(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw bad('a JSON object');
  return body as Record<string, unknown>;
}
