import { closeRedisClient, createRedisClient, pingRedis, waitForRedis } from "@syncspace/bus";
import { describe, expect, it } from "vitest";
import { createRedisTestPrefix, getTestEnv, UNREACHABLE } from "../src/index.js";

describe("redis client", () => {
  it("answers the health probe and shuts down cleanly", async () => {
    const client = createRedisClient({ url: getTestEnv().redisUrl, connectionName: "bus-test" });
    await waitForRedis(client);
    expect(await pingRedis(client)).toBe(true);
    await closeRedisClient(client);
    expect(client.status).toBe("end");
    expect(await pingRedis(client)).toBe(false);
  });

  it("reports an unreachable server as unhealthy without throwing or hanging", async () => {
    const errors: Error[] = [];
    const client = createRedisClient(
      { url: UNREACHABLE.redisUrl, connectionName: "bus-test", connectTimeoutMs: 300 },
      (error) => errors.push(error),
    );
    const startedAt = Date.now();
    expect(await pingRedis(client)).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    await closeRedisClient(client);
    expect(client.status).toBe("end");
  });

  it("isolates test files with a key prefix", async () => {
    const url = getTestEnv().redisUrl;
    const one = createRedisClient({
      url,
      connectionName: "bus-test",
      keyPrefix: createRedisTestPrefix(),
    });
    const two = createRedisClient({
      url,
      connectionName: "bus-test",
      keyPrefix: createRedisTestPrefix(),
    });
    await Promise.all([waitForRedis(one), waitForRedis(two)]);
    await one.set("k", "from-one", "EX", 30);
    expect(await one.get("k")).toBe("from-one");
    expect(await two.get("k")).toBeNull();
    await one.del("k");
    await Promise.all([closeRedisClient(one), closeRedisClient(two)]);
  });
});
