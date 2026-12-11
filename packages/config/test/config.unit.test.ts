import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { ConfigError, parseEnv, realtimeEnvSchema, webEnvSchema } from "../src/index.js";

const valid = {
  DATABASE_URL: "postgres://syncspace_app:local-dev-only-app@127.0.0.1:5432/syncspace",
  REDIS_URL: "redis://127.0.0.1:6379",
};

const validWeb = {
  ...valid,
  APP_ORIGIN: "http://127.0.0.1:3000",
  AUTH_SECRET: "fake-test-secret-0123456789-abcdefghij",
  REALTIME_URL: "wss://rt.example.test/ws",
};

const validRealtime = { ...valid, APP_ORIGIN: "http://127.0.0.1:3000" };

describe("environment parsing", () => {
  it("accepts a valid environment and applies non-secret defaults", () => {
    const env = parseEnv(realtimeEnvSchema, validRealtime);
    expect(env.NODE_ENV).toBe("development");
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.REALTIME_PORT).toBe(4001);
    expect(env.REALTIME_PUBLIC_PORT).toBe(4000);
    expect(env.BIND_HOST).toBe("127.0.0.1");
    expect(env.TRUST_PROXY).toBe(false);
  });

  it("the gateway needs the app origin, and its timings can only be lowered", () => {
    expect(() => parseEnv(realtimeEnvSchema, valid)).toThrow(/APP_ORIGIN: is required/);
    const env = parseEnv(realtimeEnvSchema, validRealtime);
    expect(env.REALTIME_SWEEP_INTERVAL_MS).toBe(60_000);
    expect(env.REALTIME_IDLE_TIMEOUT_MS).toBe(60_000);
    expect(env.REALTIME_PING_INTERVAL_MS).toBe(30_000);
    expect(env.REALTIME_DRAIN_WAIT_MS).toBe(10_000);
    expect(
      parseEnv(realtimeEnvSchema, { ...validRealtime, REALTIME_SWEEP_INTERVAL_MS: "1000" })
        .REALTIME_SWEEP_INTERVAL_MS,
    ).toBe(1000);
    expect(() =>
      parseEnv(realtimeEnvSchema, { ...validRealtime, REALTIME_SWEEP_INTERVAL_MS: "120000" }),
    ).toThrow(/REALTIME_SWEEP_INTERVAL_MS/);
  });

  it("the realtime URL is required in production and defaults to the local gateway elsewhere", () => {
    const { REALTIME_URL: _omit, ...withoutUrl } = validWeb;
    expect(() => parseEnv(webEnvSchema, withoutUrl)).toThrow(/REALTIME_URL: is required/);
    expect(parseEnv(webEnvSchema, { ...withoutUrl, APP_ENV: "test" }).REALTIME_URL).toBe(
      "ws://127.0.0.1:4000/ws",
    );
    expect(parseEnv(webEnvSchema, validWeb).REALTIME_URL).toBe("wss://rt.example.test/ws");
    for (const bad of ["https://rt.example.test/ws", "wss://rt.example.test", "rt.example.test"]) {
      expect(() => parseEnv(webEnvSchema, { ...validWeb, REALTIME_URL: bad })).toThrow(
        /REALTIME_URL/,
      );
    }
  });

  it("has no default for connection settings", () => {
    expect(() => parseEnv(webEnvSchema, {})).toThrow(ConfigError);
    try {
      parseEnv(webEnvSchema, {});
    } catch (error) {
      const issues = (error as ConfigError).issues;
      expect(issues.map((issue) => issue.variable).sort()).toEqual([
        "APP_ORIGIN",
        "AUTH_SECRET",
        "DATABASE_URL",
        "REDIS_URL",
      ]);
      expect(issues.every((issue) => issue.message === "is required")).toBe(true);
    }
  });

  it("names the variable but never echoes its value", () => {
    const leaked = "not-a-url-but-maybe-a-pasted-credential";
    try {
      parseEnv(webEnvSchema, { ...validWeb, DATABASE_URL: leaked });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toContain("DATABASE_URL");
      expect((error as Error).message).not.toContain(leaked);
    }
  });

  it("rejects the wrong protocol and out-of-range numbers", () => {
    expect(() => parseEnv(webEnvSchema, { ...validWeb, REDIS_URL: "http://127.0.0.1" })).toThrow(
      /REDIS_URL/,
    );
    expect(() => parseEnv(realtimeEnvSchema, { ...validRealtime, REALTIME_PORT: "70000" })).toThrow(
      /REALTIME_PORT/,
    );
    expect(() => parseEnv(realtimeEnvSchema, { ...validRealtime, LOG_LEVEL: "chatty" })).toThrow(
      /LOG_LEVEL/,
    );
  });

  it("requires an auth secret of at least 32 non-trivial characters, with no default", () => {
    const { AUTH_SECRET: _omit, ...withoutSecret } = validWeb;
    expect(() => parseEnv(webEnvSchema, withoutSecret)).toThrow(/AUTH_SECRET: is required/);
    expect(() => parseEnv(webEnvSchema, { ...validWeb, AUTH_SECRET: "short-but-fake" })).toThrow(
      /AUTH_SECRET: must be at least 32 characters/,
    );
    expect(() => parseEnv(webEnvSchema, { ...validWeb, AUTH_SECRET: "a".repeat(40) })).toThrow(
      /AUTH_SECRET/,
    );
    try {
      parseEnv(webEnvSchema, { ...validWeb, AUTH_SECRET: "short-but-fake" });
    } catch (error) {
      expect((error as Error).message).not.toContain("short-but-fake");
    }
  });

  it("parses the web settings and defaults to production behaviour", () => {
    const env = parseEnv(webEnvSchema, validWeb);
    expect(env.APP_ENV).toBe("production");
    expect(env.TRUST_PROXY).toBe(false);
    expect(parseEnv(webEnvSchema, { ...validWeb, TRUST_PROXY: "true" }).TRUST_PROXY).toBe(true);
    expect(() => parseEnv(webEnvSchema, { ...validWeb, TRUST_PROXY: "yes" })).toThrow(
      /TRUST_PROXY/,
    );
    for (const bad of ["127.0.0.1:3000", "http://127.0.0.1:3000/", "https://app.example/x"]) {
      expect(() => parseEnv(webEnvSchema, { ...validWeb, APP_ORIGIN: bad })).toThrow(/APP_ORIGIN/);
    }
  });

  it("loadEnvOrExit exits with code 1 and a clear message", () => {
    const script = `
      import { loadEnvOrExit, webEnvSchema } from "@syncspace/config";
      loadEnvOrExit(webEnvSchema, { service: "probe", env: { REDIS_URL: "redis://127.0.0.1:6379" } });
      console.log("should not get here");
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("should not get here");
    expect(result.stderr).toContain("[probe] Invalid configuration:");
    expect(result.stderr).toContain("DATABASE_URL: is required");
    expect(result.stderr).toContain("Refusing to start");
  });
});
