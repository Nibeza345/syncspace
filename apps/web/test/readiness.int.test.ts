import { closeRedisClient, createRedisClient, pingRedis, waitForRedis } from "@syncspace/bus";
import { readinessSchema } from "@syncspace/contracts";
import { closePool, createPool, pingDatabase } from "@syncspace/db";
import { createTestDatabase, getTestEnv, UNREACHABLE, type TestDatabase } from "@syncspace/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { livenessResponse, readinessResponse } from "../src/lib/server/readiness";

let database: TestDatabase;
const open: (() => Promise<void>)[] = [];

function pool(connectionString: string) {
  const created = createPool({
    connectionString,
    applicationName: "web-test",
    connectionTimeoutMs: 500,
  });
  open.push(() => closePool(created));
  return created;
}

function redis(url: string) {
  const created = createRedisClient({ url, connectionName: "web-test", connectTimeoutMs: 500 });
  open.push(() => closeRedisClient(created));
  return created;
}

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await Promise.all(open.map((close) => close()));
  await database.drop();
});

describe("web readiness", () => {
  it("liveness is 200, no-store, and touches nothing", async () => {
    const response = livenessResponse();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("returns 200 when PostgreSQL and Redis are up", async () => {
    const pg = pool(database.appUrl);
    const cache = redis(getTestEnv().redisUrl);
    await waitForRedis(cache);
    const response = await readinessResponse({
      postgres: () => pingDatabase(pg),
      redis: () => pingRedis(cache),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      status: "ok",
      checks: { postgres: "ok", redis: "ok" },
    });
  });

  it("returns 503 when PostgreSQL is unreachable", async () => {
    const pg = pool(UNREACHABLE.postgresUrl);
    const cache = redis(getTestEnv().redisUrl);
    await waitForRedis(cache);
    const response = await readinessResponse({
      postgres: () => pingDatabase(pg),
      redis: () => pingRedis(cache),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "unavailable",
      checks: { postgres: "fail", redis: "ok" },
    });
  });

  it("returns 503 when Redis is unreachable", async () => {
    const pg = pool(database.appUrl);
    const cache = redis(UNREACHABLE.redisUrl);
    const response = await readinessResponse({
      postgres: () => pingDatabase(pg),
      redis: () => pingRedis(cache),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "unavailable",
      checks: { postgres: "ok", redis: "fail" },
    });
  });

  it("exposes status words only, never error text, hosts or versions", async () => {
    const response = await readinessResponse({
      postgres: () => pingDatabase(pool(UNREACHABLE.postgresUrl)),
      redis: () => pingRedis(redis(UNREACHABLE.redisUrl)),
    });
    const text = await response.text();
    expect(readinessSchema.safeParse(JSON.parse(text)).success).toBe(true);
    expect(text).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|refused|error|version|postgres:\/\//i);
  });
});
