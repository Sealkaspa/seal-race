/** Token buckets, per key (an IP) or standalone (a socket). */

export class TokenBucket {
  private tokens: number;
  private last: number;
  private readonly burst: number;
  private readonly refillMs: number;

  /** `burst` tokens, one more every `refillMs`. */
  constructor(burst: number, refillMs: number, now: number) {
    this.burst = burst;
    this.refillMs = refillMs;
    this.tokens = burst;
    this.last = now;
  }

  take(now: number, n = 1): boolean {
    if (now > this.last) {
      this.tokens = Math.min(this.burst, this.tokens + (now - this.last) / this.refillMs);
      this.last = now;
    }
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }

  full(now: number): boolean {
    return Math.min(this.burst, this.tokens + (now - this.last) / this.refillMs) >= this.burst;
  }
}

export class KeyedLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly burst: number;
  private readonly refillMs: number;

  constructor(burst: number, refillMs: number) {
    this.burst = burst;
    this.refillMs = refillMs;
  }

  take(key: string, now: number): boolean {
    let b = this.buckets.get(key);
    if (!b) {
      b = new TokenBucket(this.burst, this.refillMs, now);
      this.buckets.set(key, b);
    }
    return b.take(now);
  }

  /** Forget keys whose bucket refilled completely. */
  sweep(now: number): void {
    for (const [k, b] of this.buckets) if (b.full(now)) this.buckets.delete(k);
  }

  get size(): number {
    return this.buckets.size;
  }
}
