import { fileURLToPath } from "node:url";
import {
  createTestDatabase,
  getFreePort,
  getTestEnv,
  spawnProcess,
  UNREACHABLE,
  type SpawnedProcess,
  type TestDatabase,
} from "@syncspace/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const ENTRY = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const SHUTDOWN_TIMEOUT_MS = 5000;

let database: TestDatabase;
const running: SpawnedProcess[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
});

afterEach(() => {
  for (const proc of running.splice(0)) {
    proc.kill();
  }
});

afterAll(async () => {
  await database.drop();
});

async function start(overrides: Record<string, string> = {}) {
  const port = await getFreePort();
  const proc = spawnProcess(ENTRY, {
    NODE_ENV: "test",
    LOG_LEVEL: "info",
    DATABASE_URL: database.appUrl,
    REDIS_URL: getTestEnv().redisUrl,
    WORKER_PORT: String(port),
    SHUTDOWN_TIMEOUT_MS: String(SHUTDOWN_TIMEOUT_MS),
    ...overrides,
  });
  running.push(proc);
  await proc.waitForLog("started");
  return Object.assign(proc, { url: `http://127.0.0.1:${port}` });
}

async function waitForStatus(url: string, expected: number, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await fetch(url);
    if (response.status === expected || Date.now() > deadline) {
      return response;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("worker process", () => {
  it("reports liveness and readiness with no-store and status words only", async () => {
    const proc = await start();
    const live = await fetch(`${proc.url}/healthz`);
    expect(live.status).toBe(200);
    expect(live.headers.get("cache-control")).toBe("no-store");
    expect(await live.json()).toEqual({ status: "ok" });

    const ready = await waitForStatus(`${proc.url}/readyz`, 200);
    expect(ready.status).toBe(200);
    expect(ready.headers.get("cache-control")).toBe("no-store");
    expect(await ready.json()).toEqual({ status: "ok", checks: { postgres: "ok", redis: "ok" } });

    expect((await fetch(`${proc.url}/anything-else`)).status).toBe(404);
  });

  it("readiness is 503 when PostgreSQL is unreachable", async () => {
    const proc = await start({ DATABASE_URL: UNREACHABLE.postgresUrl });
    const ready = await waitForStatus(`${proc.url}/readyz`, 503);
    expect(ready.status).toBe(503);
    const text = await ready.text();
    expect(JSON.parse(text)).toMatchObject({ status: "unavailable", checks: { postgres: "fail" } });
    expect(text).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|refused|version/i);
    expect((await fetch(`${proc.url}/healthz`)).status).toBe(200);
  });

  it("readiness is 503 when Redis is unreachable", async () => {
    const proc = await start({ REDIS_URL: UNREACHABLE.redisUrl });
    const ready = await waitForStatus(`${proc.url}/readyz`, 503);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({ status: "unavailable", checks: { redis: "fail" } });
  });

  it("shuts down gracefully with exit code 0 within the timeout and logs it", async () => {
    const proc = await start();
    await waitForStatus(`${proc.url}/readyz`, 200);
    const startedAt = Date.now();
    const code = await proc.shutdown(SHUTDOWN_TIMEOUT_MS);
    expect(code).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(SHUTDOWN_TIMEOUT_MS);
    const messages = proc.logs().map((line) => line.msg);
    expect(messages).toContain("shutdown started");
    expect(messages).toContain("shutdown complete");
    const started = proc.logs().find((line) => line.msg === "shutdown started");
    // Windows has no POSIX signals; see spawnProcess().shutdown.
    expect(started?.reason).toBe(process.platform === "win32" ? "ipc" : "SIGTERM");
    await expect(fetch(`${proc.url}/healthz`)).rejects.toThrow();
  });

  it("refuses to start with invalid configuration and says why", async () => {
    const proc = spawnProcess(ENTRY, { DATABASE_URL: database.appUrl, REDIS_URL: "" });
    running.push(proc);
    expect(await proc.exited).toBe(1);
    expect(proc.output()).toContain("[worker] Invalid configuration:");
    expect(proc.output()).toContain("REDIS_URL");
    expect(proc.output()).not.toContain(database.appUrl);
  });

  it("never writes connection strings to its logs", async () => {
    const proc = await start({ DATABASE_URL: UNREACHABLE.postgresUrl, LOG_LEVEL: "debug" });
    await waitForStatus(`${proc.url}/readyz`, 503);
    await proc.shutdown();
    expect(proc.output()).not.toContain("postgres://");
    expect(proc.output()).not.toContain("redis://");
  });

  it("processes the heartbeat job through pg-boss as the application role", async () => {
    const proc = await start();
    await proc.waitForLog("job queue started");
    const processed = await proc.waitForLog("heartbeat job processed", 20_000);
    expect(processed.queue).toBe("system.heartbeat");
    expect(await proc.shutdown()).toBe(0);
  });
});
