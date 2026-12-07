import { createHash } from "node:crypto";
import { waitForRedis, type RedisClient } from "./index.js";

/** One limit: at most `limit` requests per sliding `windowMs`. */
export interface RateLimitRule {
  /** Stable name, used in keys and logs, for example `auth-signin-ip`. */
  name: string;
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  /** Requests left in the current window after this one. */
  remaining: number;
  /** Seconds until the window has fully moved on (for `RateLimit-Reset`). */
  resetSeconds: number;
  /** Seconds the caller should wait before retrying; 0 when allowed. */
  retryAfterSeconds: number;
  /** Which store decided: Redis, or the in-memory fallback. */
  store: "redis" | "memory";
}

/**
 * Sliding-window counter. Two fixed windows are kept; the previous window's
 * count is weighted by how much of it still overlaps the sliding window:
 *
 *   estimate = previous × (1 − elapsedFraction) + current
 *
 * A request is allowed when `estimate + 1 <= limit`, and only allowed requests
 * are counted. The script runs atomically in Redis (and in Valkey).
 */
const SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local previous = tonumber(redis.call('GET', KEYS[2]) or '0')
local limit = tonumber(ARGV[1])
local weightMillionths = tonumber(ARGV[3])
local estimate = previous * weightMillionths / 1000000 + current
if estimate + 1 > limit then
  return {0, current, previous}
end
current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) * 2)
end
return {1, current, previous}
`;

interface Counts {
  current: number;
  previous: number;
}

function hashKey(key: string): string {
  // Keys can contain e-mail addresses and IPs; Redis never sees them in clear.
  return createHash("sha256").update(key).digest("base64url").slice(0, 32);
}

/** Exported for unit tests: the decision, given the counts and the clock. */
export function evaluate(
  rule: RateLimitRule,
  counts: Counts,
  allowed: boolean,
  now: number,
): Omit<RateLimitResult, "store"> {
  const { limit, windowMs } = rule;
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const elapsed = (now - windowStart) / windowMs;
  const weight = 1 - elapsed;
  const estimate = counts.previous * weight + counts.current;
  const remaining = Math.max(0, Math.floor(limit - estimate));
  const resetSeconds = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
  if (allowed) {
    return { allowed, limit, remaining, resetSeconds, retryAfterSeconds: 0 };
  }
  let waitMs: number;
  if (counts.current + 1 <= limit) {
    // Blocked only by the previous window's weight: wait until it has faded.
    const neededElapsed = 1 - (limit - 1 - counts.current) / Math.max(counts.previous, 1);
    waitMs = Math.max(0, neededElapsed - elapsed) * windowMs;
  } else {
    // The current window is full: wait for the next window, then for this
    // window's weight (as the next one's "previous") to fade enough.
    const neededElapsedNext = Math.max(0, 1 - (limit - 1) / counts.current);
    waitMs = (1 - elapsed) * windowMs + neededElapsedNext * windowMs;
  }
  return {
    allowed,
    limit,
    remaining: 0,
    resetSeconds,
    retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
  };
}

/** Per-process fallback store with the same algorithm. */
class MemoryStore {
  private readonly counters = new Map<string, { count: number; expiresAt: number }>();

  constructor(private readonly maxKeys: number) {}

  private get(key: string, now: number): number {
    const entry = this.counters.get(key);
    if (entry === undefined) return 0;
    if (entry.expiresAt <= now) {
      this.counters.delete(key);
      return 0;
    }
    return entry.count;
  }

  consume(
    currentKey: string,
    previousKey: string,
    rule: RateLimitRule,
    now: number,
    weight: number,
  ): { allowed: boolean } & Counts {
    const current = this.get(currentKey, now);
    const previous = this.get(previousKey, now);
    if (previous * weight + current + 1 > rule.limit) {
      return { allowed: false, current, previous };
    }
    if (!this.counters.has(currentKey) && this.counters.size >= this.maxKeys) {
      this.evict(now);
    }
    this.counters.set(currentKey, { count: current + 1, expiresAt: now + rule.windowMs * 2 });
    return { allowed: true, current: current + 1, previous };
  }

  private evict(now: number): void {
    for (const [key, entry] of this.counters) {
      if (entry.expiresAt <= now) this.counters.delete(key);
    }
    // Still full: drop the oldest insertions. Fail-safe for memory, at the
    // cost of forgetting some counters under an extreme key flood.
    const excess = this.counters.size - Math.floor(this.maxKeys * 0.9);
    if (excess > 0) {
      let dropped = 0;
      for (const key of this.counters.keys()) {
        if (dropped >= excess) break;
        this.counters.delete(key);
        dropped += 1;
      }
    }
  }
}

export interface RateLimiterOptions {
  redis: RedisClient;
  /** Key prefix, for example `rl:` (tests use a unique prefix). */
  prefix?: string;
  /** Called when Redis cannot be used and the memory store decided instead. */
  onFallback?: (error: unknown) => void;
  /** Upper bound on keys in the memory fallback. */
  maxMemoryKeys?: number;
  /**
   * How long the first decision may wait for the initial connection, so that
   * a freshly started process does not split its counts between the memory
   * store and Redis. Waited for once; outages later fall back immediately.
   */
  startupWaitMs?: number;
  now?: () => number;
}

/**
 * Redis-backed rate limiter. When Redis is unreachable it falls back to a
 * per-process in-memory window, so limits still apply (fail-safe, not
 * fail-open; API.md §6).
 */
export class RateLimiter {
  private readonly memory: MemoryStore;
  private readonly prefix: string;
  private readonly now: () => number;
  private startup: Promise<void> | undefined;

  constructor(private readonly options: RateLimiterOptions) {
    this.memory = new MemoryStore(options.maxMemoryKeys ?? 50_000);
    this.prefix = options.prefix ?? "rl:";
    this.now = options.now ?? Date.now;
  }

  private awaitFirstConnection(): Promise<void> {
    const { redis } = this.options;
    this.startup ??=
      redis.status === "ready" || redis.status === "end"
        ? Promise.resolve()
        : waitForRedis(redis, this.options.startupWaitMs ?? 1000).catch(() => undefined);
    return this.startup;
  }

  async consume(rule: RateLimitRule, key: string): Promise<RateLimitResult> {
    await this.awaitFirstConnection();
    const now = this.now();
    const window = Math.floor(now / rule.windowMs);
    const elapsed = (now - window * rule.windowMs) / rule.windowMs;
    const weight = 1 - elapsed;
    const base = `${this.prefix}${rule.name}:${hashKey(key)}:`;
    const currentKey = `${base}${window}`;
    const previousKey = `${base}${window - 1}`;

    if (this.options.redis.status === "ready") {
      try {
        const reply = (await this.options.redis.eval(
          SCRIPT,
          2,
          currentKey,
          previousKey,
          String(rule.limit),
          String(rule.windowMs),
          String(Math.round(weight * 1_000_000)),
        )) as [number, number, number];
        const [allowed, current, previous] = reply;
        return {
          ...evaluate(rule, { current, previous }, allowed === 1, now),
          store: "redis",
        };
      } catch (error) {
        this.options.onFallback?.(error);
      }
    } else {
      this.options.onFallback?.(new Error(`Redis not ready (${this.options.redis.status})`));
    }
    const result = this.memory.consume(currentKey, previousKey, rule, now, weight);
    return { ...evaluate(rule, result, result.allowed, now), store: "memory" };
  }
}
