import { createHash, randomUUID } from "node:crypto";
import {
  closeRedisClient,
  createChannelSubscriber,
  createRedisClient,
  issueTicket,
  type RedisClient,
  redeemTicket,
  waitForRedis,
} from "@syncspace/bus";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getTestEnv, startTcpProxy, UNREACHABLE } from "../src/index.js";

/**
 * Realtime tickets and the channel subscriber of `@syncspace/bus` against a
 * real Redis (REALTIME_PROTOCOL §2, §8; ADR 0008, ADR 0011).
 */

let redis: RedisClient;

beforeAll(async () => {
  redis = createRedisClient({ url: getTestEnv().redisUrl, connectionName: "realtime-bus-test" });
  await waitForRedis(redis);
});

afterAll(async () => {
  await closeRedisClient(redis);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(probe: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

describe("tickets", () => {
  const input = () => ({
    userId: randomUUID(),
    sessionId: randomUUID(),
    audience: "gateway" as const,
  });

  it("a ticket is 32 random bytes, stored only as its SHA-256, for 30 seconds", async () => {
    const owner = input();
    const now = new Date();
    const issued = await issueTicket(redis, owner, { now });
    expect(Buffer.from(issued.ticket, "base64url")).toHaveLength(32);
    expect(issued.expiresAt.getTime() - now.getTime()).toBe(30_000);
    const key = `rt:ticket:${createHash("sha256").update(issued.ticket).digest("hex")}`;
    const stored = await redis.get(key);
    expect(stored).not.toContain(issued.ticket);
    expect(JSON.parse(String(stored))).toEqual({ ...owner, issuedAt: now.toISOString() });
    const ttl = await redis.pttl(key);
    expect(ttl).toBeGreaterThan(29_000);
    expect(ttl).toBeLessThanOrEqual(30_000);
    expect((await issueTicket(redis, owner)).ticket).not.toBe(issued.ticket);
  });

  it("a ticket works once: of 20 concurrent redemptions exactly one gets the record", async () => {
    const owner = input();
    const { ticket } = await issueTicket(redis, owner);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => redeemTicket(redis, ticket)),
    );
    const winners = results.filter((result) => result !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toMatchObject(owner);
    expect(await redeemTicket(redis, ticket)).toBeNull();
  });

  it("an expired, unknown or malformed ticket redeems to null", async () => {
    const { ticket } = await issueTicket(redis, input(), { ttlMs: 100 });
    await sleep(200);
    expect(await redeemTicket(redis, ticket)).toBeNull();
    expect(await redeemTicket(redis, "FAKE-TICKET-VALUE")).toBeNull();
    // A value that is not a ticket record (someone wrote to the key) is refused and consumed.
    const forged = "forged-ticket-value";
    const key = `rt:ticket:${createHash("sha256").update(forged).digest("hex")}`;
    await redis.set(key, JSON.stringify({ userId: "admin", audience: "gateway" }), "PX", 5000);
    expect(await redeemTicket(redis, forged)).toBeNull();
    expect(await redis.exists(key)).toBe(0);
  });

  it("issuing and redeeming throw when Redis is unavailable", async () => {
    const down = createRedisClient({
      url: UNREACHABLE.redisUrl,
      connectionName: "realtime-bus-down",
      connectTimeoutMs: 300,
    });
    try {
      await expect(issueTicket(down, input())).rejects.toThrow();
      await expect(redeemTicket(down, "FAKE-TICKET-VALUE")).rejects.toThrow();
    } finally {
      await closeRedisClient(down);
    }
  });
});

describe("channel subscriber", () => {
  it("holds one Redis subscription per channel however many references, and drops it with the last", async () => {
    const channel = `rt:test:${randomUUID()}`;
    const received: string[] = [];
    let ready = false;
    const subscriber = createChannelSubscriber({
      url: getTestEnv().redisUrl,
      connectionName: "subscriber-test",
      onMessage: (from, message) => received.push(`${from}|${message}`),
      onReady: () => (ready = true),
    });
    try {
      await until(() => ready, "the subscriber");
      expect(subscriber.isReady()).toBe(true);
      expect(subscriber.channelCount()).toBe(0);

      await Promise.all([subscriber.acquire(channel), subscriber.acquire(channel)]);
      expect(subscriber.channelCount()).toBe(1);
      // One subscriber at Redis, and one delivery per publish.
      expect(await redis.publish(channel, "one")).toBe(1);
      await until(() => received.length === 1, "the first message");

      subscriber.release(channel);
      expect(subscriber.channelCount()).toBe(1);
      expect(await redis.publish(channel, "two")).toBe(1);
      await until(() => received.length === 2, "the second message");

      subscriber.release(channel);
      expect(subscriber.channelCount()).toBe(0);
      await sleep(100);
      expect(await redis.publish(channel, "three")).toBe(0);
      expect(received).toEqual([`${channel}|one`, `${channel}|two`]);
    } finally {
      await subscriber.close();
    }
    expect(subscriber.isReady()).toBe(false);
  });

  it("delivers the messages of a channel in publish order", async () => {
    const channel = `rt:test:${randomUUID()}`;
    const received: string[] = [];
    let ready = false;
    const subscriber = createChannelSubscriber({
      url: getTestEnv().redisUrl,
      connectionName: "subscriber-order-test",
      onMessage: (_from, message) => received.push(message),
      onReady: () => (ready = true),
    });
    try {
      await until(() => ready, "the subscriber");
      await subscriber.acquire(channel);
      const sent = Array.from({ length: 500 }, (_, index) => String(index));
      for (const message of sent) void redis.publish(channel, message);
      await until(() => received.length === sent.length, "500 messages");
      expect(received).toEqual(sent);
    } finally {
      await subscriber.close();
    }
  });

  it("after a connection loss it resubscribes every held channel, then reports ready again", async () => {
    const proxy = await startTcpProxy(getTestEnv().redisUrl);
    const held = [`rt:test:${randomUUID()}`, `rt:test:${randomUUID()}`];
    const always = `rt:test:${randomUUID()}`;
    const received: string[] = [];
    const readies: boolean[] = [];
    const subscriber = createChannelSubscriber({
      url: proxy.url,
      connectionName: "subscriber-reconnect-test",
      channels: [always],
      onMessage: (from) => received.push(from),
      onReady: (reconnected) => readies.push(reconnected),
    });
    try {
      await until(() => readies.length === 1, "the subscriber");
      expect(readies).toEqual([false]);
      for (const channel of held) await subscriber.acquire(channel);
      expect(subscriber.channelCount()).toBe(3);

      proxy.sever();
      await until(() => !subscriber.isReady(), "the connection to drop");
      // Not connected: nothing can be acquired, and nothing is half-held.
      await expect(subscriber.acquire(`rt:test:${randomUUID()}`)).rejects.toThrow();
      expect(subscriber.channelCount()).toBe(3);
      // Released while disconnected: not resubscribed afterwards.
      subscriber.release(held[1] ?? "");
      expect(await redis.publish(held[0] ?? "", "lost")).toBe(0);

      proxy.restore();
      await until(() => readies.length === 2, "the reconnect", 15_000);
      expect(readies).toEqual([false, true]);
      expect(subscriber.isReady()).toBe(true);
      expect(await redis.publish(held[0] ?? "", "again")).toBe(1);
      expect(await redis.publish(always, "again")).toBe(1);
      expect(await redis.publish(held[1] ?? "", "released")).toBe(0);
      await until(() => received.length === 2, "the messages after the reconnect");
      expect(received.sort()).toEqual([always, held[0]].sort());
    } finally {
      await subscriber.close();
      await proxy.close();
    }
  });
});
