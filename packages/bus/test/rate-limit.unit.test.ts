import { describe, expect, it } from "vitest";
import { evaluate, RateLimiter, type RateLimitRule } from "../src/rate-limit.js";
import type { RedisClient } from "../src/index.js";

const rule: RateLimitRule = { name: "t", limit: 5, windowMs: 60_000 };

/** A client that is never ready: every decision comes from the memory store. */
const offline = { status: "end" } as unknown as RedisClient;

describe("sliding-window decision", () => {
  it("allows up to the limit in a fresh window", () => {
    expect(evaluate(rule, { current: 5, previous: 0 }, true, 0).remaining).toBe(0);
  });

  it("weights the previous window by its remaining overlap", () => {
    // Half-way through the window: 8 × 0.5 + 0 = 4, so one more fits.
    const r = evaluate(rule, { current: 0, previous: 8 }, true, 30_000);
    expect(r.remaining).toBe(1);
  });

  it("computes Retry-After when the current window is full", () => {
    const r = evaluate(rule, { current: 5, previous: 0 }, false, 10_000);
    // 50 s left in this window, then 20 % of the next one (1 − 4/5).
    expect(r.retryAfterSeconds).toBe(62);
  });

  it("computes Retry-After when only the previous window blocks", () => {
    const r = evaluate(rule, { current: 0, previous: 10 }, false, 0);
    // Needs 10 × (1 − e) ≤ 4, so e ≥ 0.6: 36 s.
    expect(r.retryAfterSeconds).toBe(36);
  });
});

describe("memory fallback", () => {
  it("enforces the limit per key when Redis is unavailable", async () => {
    let fallbacks = 0;
    let now = 1_000_000_000;
    const limiter = new RateLimiter({
      redis: offline,
      now: () => now,
      onFallback: () => fallbacks++,
    });
    const results = [];
    for (let i = 0; i < 6; i += 1) results.push(await limiter.consume(rule, "198.51.100.7"));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, true, true, false]);
    expect(results.every((r) => r.store === "memory")).toBe(true);
    expect(results[5]?.retryAfterSeconds).toBeGreaterThan(0);
    expect(fallbacks).toBe(6);
    // Another key is independent.
    expect((await limiter.consume(rule, "198.51.100.8")).allowed).toBe(true);
    // Two windows later the key is free again.
    now += 120_000;
    expect((await limiter.consume(rule, "198.51.100.7")).allowed).toBe(true);
  });

  it("stays bounded under a flood of distinct keys", async () => {
    const limiter = new RateLimiter({ redis: offline, maxMemoryKeys: 100 });
    for (let i = 0; i < 1000; i += 1) await limiter.consume(rule, `k${i}`);
    expect((await limiter.consume(rule, "fresh")).allowed).toBe(true);
  });
});
