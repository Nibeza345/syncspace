import { closeRedisClient, createRedisClient, RateLimiter, waitForRedis } from "@syncspace/bus";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRedisTestPrefix, getTestEnv } from "../src/index.js";

const rule = { name: "auth-signin-ip", limit: 5, windowMs: 60_000 };
let redis: ReturnType<typeof createRedisClient>;

beforeAll(async () => {
  redis = createRedisClient({ url: getTestEnv().redisUrl, connectionName: "rate-limit-test" });
  await waitForRedis(redis);
});

afterAll(async () => {
  await closeRedisClient(redis);
});

describe("rate limiter on Redis", () => {
  it("allows five requests per key and rejects the sixth with Retry-After", async () => {
    const limiter = new RateLimiter({ redis, prefix: createRedisTestPrefix() });
    const results = [];
    for (let i = 0; i < 6; i += 1) results.push(await limiter.consume(rule, "203.0.113.9"));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, true, true, false]);
    expect(results.every((r) => r.store === "redis")).toBe(true);
    expect(results[5]?.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("shares counters between limiter instances (two web processes)", async () => {
    const prefix = createRedisTestPrefix();
    const a = new RateLimiter({ redis, prefix });
    const b = new RateLimiter({ redis, prefix });
    for (let i = 0; i < 5; i += 1) await (i % 2 === 0 ? a : b).consume(rule, "k");
    expect((await b.consume(rule, "k")).allowed).toBe(false);
  });

  it("is atomic under concurrent requests", async () => {
    const limiter = new RateLimiter({ redis, prefix: createRedisTestPrefix() });
    const results = await Promise.all(
      Array.from({ length: 30 }, () => limiter.consume(rule, "burst")),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("never stores the raw key in Redis", async () => {
    const prefix = createRedisTestPrefix();
    const limiter = new RateLimiter({ redis, prefix });
    await limiter.consume(rule, "person@example.test");
    const keys = await redis.keys(`${prefix}*`);
    expect(keys.length).toBe(1);
    expect(keys.join()).not.toContain("person@example.test");
  });

  it("decides in Redis from the very first request of a freshly created client", async () => {
    const client = createRedisClient({ url: getTestEnv().redisUrl, connectionName: "rl-fresh" });
    const limiter = new RateLimiter({ redis: client, prefix: createRedisTestPrefix() });
    try {
      expect((await limiter.consume(rule, "fresh")).store).toBe("redis");
    } finally {
      await closeRedisClient(client);
    }
  });

  it("falls back to memory when Redis goes away mid-flight", async () => {
    const client = createRedisClient({ url: getTestEnv().redisUrl, connectionName: "rl-fallback" });
    await waitForRedis(client);
    const limiter = new RateLimiter({ redis: client, prefix: createRedisTestPrefix() });
    expect((await limiter.consume(rule, "x")).store).toBe("redis");
    await closeRedisClient(client);
    const after = [];
    for (let i = 0; i < 6; i += 1) after.push(await limiter.consume(rule, "x"));
    expect(after.every((r) => r.store === "memory")).toBe(true);
    expect(after.map((r) => r.allowed)).toEqual([true, true, true, true, true, false]);
  });
});
