import { describe, expect, it } from "vitest";
import {
  createLogger,
  currentRequestId,
  REDACTED,
  REDACTED_KEY_FRAGMENTS,
  redactDeep,
  resolveRequestId,
  runWithRequestId,
} from "../src/index.js";

function capture() {
  const lines: string[] = [];
  const logger = createLogger({
    service: "test",
    level: "debug",
    destination: { write: (line: string) => void lines.push(line) },
  });
  return { logger, lines, last: () => JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown> };
}

describe("logger redaction", () => {
  it.each(REDACTED_KEY_FRAGMENTS)("redacts the top-level key %s", (key) => {
    const { logger, lines, last } = capture();
    logger.info({ [key]: "s3cr3t-value-123", safe: "visible" }, "event");
    expect(last()[key]).toBe(REDACTED);
    expect(last().safe).toBe("visible");
    expect(lines.join("")).not.toContain("s3cr3t-value-123");
  });

  it.each(REDACTED_KEY_FRAGMENTS)("redacts %s when nested in objects and arrays", (key) => {
    const { logger, lines } = capture();
    logger.info(
      {
        request: {
          headers: { [key]: "s3cr3t-value-123" },
          items: [{ deep: { [key]: "s3cr3t-value-123" } }],
        },
      },
      "event",
    );
    expect(lines.join("")).not.toContain("s3cr3t-value-123");
    const parsed = JSON.parse(lines[0] ?? "{}") as {
      request: { headers: Record<string, string>; items: { deep: Record<string, string> }[] };
    };
    expect(parsed.request.headers[key]).toBe(REDACTED);
    expect(parsed.request.items[0]?.deep[key]).toBe(REDACTED);
  });

  it("matches keys by case-insensitive substring", () => {
    const out = redactDeep({
      accessToken: "a",
      "Set-Cookie": "b",
      DB_PASSWORD: "c",
      clientSecret: "d",
      Authorization: "e",
      realtimeTicket: "f",
      username: "mei",
    });
    expect(out).toEqual({
      accessToken: REDACTED,
      "Set-Cookie": REDACTED,
      DB_PASSWORD: REDACTED,
      clientSecret: REDACTED,
      Authorization: REDACTED,
      realtimeTicket: REDACTED,
      username: "mei",
    });
  });

  it("does not mutate the input and survives cycles", () => {
    const input: Record<string, unknown> = { password: "p", nested: { token: "t" } };
    input.self = input;
    const out = redactDeep(input);
    expect(input.password).toBe("p");
    expect((out as { self: unknown }).self).toBe("[Circular]");
  });

  it("strips extra properties from errors", () => {
    const { logger, lines } = capture();
    const error = Object.assign(new Error("connect failed"), {
      connectionString: "postgres://user:FAKE-not-a-real-credential@db.internal.example/app",
    });
    logger.error({ err: error }, "boom");
    expect(lines.join("")).toContain("connect failed");
    expect(lines.join("")).not.toContain("FAKE-not-a-real-credential");
    expect(lines.join("")).not.toContain("db.internal.example");
  });

  it("scrubs query parameters and URL credentials from error messages and stacks", () => {
    const { logger, lines } = capture();
    const error = new Error(
      'Failed query: select "id" from "sessions" where "token" = $1\nparams: fake-session-token-123',
    );
    logger.error({ err: error }, "lookup failed");
    logger.error(
      { err: new Error("connect to postgres://u:fake-pass-456@db.example/x failed") },
      "x",
    );
    const out = lines.join("");
    expect(out).toContain("Failed query");
    expect(out).not.toContain("fake-session-token-123");
    expect(out).not.toContain("fake-pass-456");
  });

  it("writes structured JSON with service, level and ISO time", () => {
    const { logger, last } = capture();
    logger.info("hello");
    expect(last()).toMatchObject({ service: "test", level: "info", msg: "hello" });
    expect(String(last().time)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe("request id", () => {
  it("keeps a well-formed incoming id and replaces anything else", () => {
    expect(resolveRequestId("abc-123_DEF.456")).toBe("abc-123_DEF.456");
    for (const bad of [
      undefined,
      null,
      "",
      "short",
      "has space in it",
      "x".repeat(200),
      "a\nb-injected",
    ]) {
      expect(resolveRequestId(bad)).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("adds the current request id to every log line", async () => {
    const { logger, last } = capture();
    await runWithRequestId("req-abcdef12", async () => {
      await Promise.resolve();
      logger.info("inside");
    });
    expect(last().requestId).toBe("req-abcdef12");
    logger.info("outside");
    expect(last().requestId).toBeUndefined();
  });

  it("exposes the id to nested async work", async () => {
    expect(currentRequestId()).toBeUndefined();
    await runWithRequestId("req-12345678", async () => {
      await Promise.resolve();
      expect(currentRequestId()).toBe("req-12345678");
    });
  });
});
