/**
 * Per-connection limits (REALTIME_PROTOCOL §11): a token bucket for client
 * frames and a sliding count of violations.
 */

/** `capacity` tokens, refilled evenly over `windowMs`. */
export class TokenBucket {
  private tokens: number;
  private updatedAt: number;
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(capacity: number, windowMs: number, now: number) {
    this.capacity = capacity;
    this.refillPerMs = capacity / windowMs;
    this.tokens = capacity;
    this.updatedAt = now;
  }

  /** Takes one token. When none is left, says how long until the next one. */
  take(now: number): { allowed: true } | { allowed: false; retryAfterMs: number } {
    this.tokens = Math.min(this.capacity, this.tokens + (now - this.updatedAt) * this.refillPerMs);
    this.updatedAt = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { allowed: true };
    }
    return { allowed: false, retryAfterMs: Math.ceil((1 - this.tokens) / this.refillPerMs) };
  }
}

/** Counts occurrences inside a sliding window. */
export class Strikes {
  private times: number[] = [];
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** Records one occurrence; true when it is the `limit`-th inside the window. */
  strike(now: number): boolean {
    this.times = this.times.filter((time) => now - time < this.windowMs);
    this.times.push(now);
    return this.times.length >= this.limit;
  }
}
