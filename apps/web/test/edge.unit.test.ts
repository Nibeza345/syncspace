import type { IncomingHttpHeaders } from "node:http";
import { describe, expect, it } from "vitest";
import {
  CLIENT_IP_HEADER,
  contentSecurityPolicy,
  installConsoleGuard,
  type EdgeSettings,
  logPath,
  NONCE_HEADER,
  prepareRequest,
  realtimeOriginOf,
  resolveClientIp,
  securityHeaders,
} from "../server/edge.ts";

const off: EdgeSettings = { trustProxy: false, production: false, dev: false };
const proxied: EdgeSettings = { ...off, trustProxy: true };

describe("client IP", () => {
  it("ignores X-Forwarded-For unless the proxy is trusted", () => {
    const headers = { "x-forwarded-for": "203.0.113.50" };
    expect(resolveClientIp(headers, "198.51.100.7", false)).toBe("198.51.100.7");
    expect(resolveClientIp(headers, "198.51.100.7", true)).toBe("203.0.113.50");
  });

  it("takes the address the proxy appended, not one the client prepended", () => {
    const headers = { "x-forwarded-for": "1.2.3.4, 203.0.113.50" };
    expect(resolveClientIp(headers, "10.0.0.2", true)).toBe("203.0.113.50");
  });

  it("falls back to the socket for garbage and unwraps IPv4-mapped addresses", () => {
    expect(resolveClientIp({ "x-forwarded-for": "not-an-ip" }, "::ffff:127.0.0.1", true)).toBe(
      "127.0.0.1",
    );
  });
});

describe("request preparation", () => {
  it("removes client-supplied internal and forwarding headers", () => {
    const headers: IncomingHttpHeaders = {
      [CLIENT_IP_HEADER]: "6.6.6.6",
      [NONCE_HEADER]: "attacker",
      "content-security-policy": "script-src 'nonce-attacker'",
      "x-middleware-subrequest": "middleware",
      "x-forwarded-for": "6.6.6.6",
      "x-forwarded-host": "evil.example",
      "x-request-id": "attacker-chosen-id",
    };
    const context = prepareRequest(headers, "198.51.100.7", off);
    expect(context.clientIp).toBe("198.51.100.7");
    expect(headers[CLIENT_IP_HEADER]).toBe("198.51.100.7");
    expect(headers["x-forwarded-for"]).toBe("198.51.100.7");
    expect(headers["x-forwarded-host"]).toBeUndefined();
    expect(headers["x-middleware-subrequest"]).toBeUndefined();
    expect(headers[NONCE_HEADER]).toBe(context.nonce);
    expect(headers["content-security-policy"]).toContain(`'nonce-${context.nonce}'`);
    expect(context.requestId).not.toBe("attacker-chosen-id");
    expect(headers["x-request-id"]).toBe(context.requestId);
  });

  it("keeps a well-formed request ID from a trusted proxy", () => {
    const headers: IncomingHttpHeaders = { "x-request-id": "edge-0123456789" };
    expect(prepareRequest(headers, "10.0.0.2", proxied).requestId).toBe("edge-0123456789");
  });

  it("uses a fresh nonce for every request", () => {
    const a = prepareRequest({}, "198.51.100.7", off).nonce;
    const b = prepareRequest({}, "198.51.100.7", off).nonce;
    expect(a).not.toBe(b);
    expect(Buffer.from(a, "base64")).toHaveLength(16);
  });
});

describe("security headers", () => {
  it("builds a nonce CSP with no unsafe-inline scripts and no framing", () => {
    const csp = contentSecurityPolicy("abc", off);
    const script = csp.split("; ").find((d) => d.startsWith("script-src")) ?? "";
    expect(script).toContain("'nonce-abc'");
    expect(script).not.toContain("unsafe-inline");
    expect(script).not.toContain("unsafe-eval");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain("upgrade-insecure-requests");
  });

  it("connect-src is self plus exactly the gateway origin: no wildcard, no scheme-only source", () => {
    const connectOf = (settings: EdgeSettings) =>
      contentSecurityPolicy("abc", settings)
        .split("; ")
        .find((directive) => directive.startsWith("connect-src"));
    expect(connectOf(off)).toBe("connect-src 'self'");
    expect(
      connectOf({ ...off, realtimeOrigin: realtimeOriginOf("wss://rt.example.test/ws") }),
    ).toBe("connect-src 'self' wss://rt.example.test");
    expect(
      connectOf({ ...off, realtimeOrigin: realtimeOriginOf("ws://127.0.0.1:4000/ws?x=1#y") }),
    ).toBe("connect-src 'self' ws://127.0.0.1:4000");
    for (const settings of [off, { ...off, realtimeOrigin: "wss://rt.example.test" }]) {
      const connect = connectOf(settings) ?? "";
      expect(connect).not.toContain("*");
      expect(connect.split(" ")).not.toContain("ws:");
      expect(connect.split(" ")).not.toContain("wss:");
      expect(connect.split(" ")).not.toContain("https:");
    }
  });

  it("refuses a gateway URL that is not ws: or wss:", () => {
    expect(() => realtimeOriginOf("https://rt.example.test/ws")).toThrow();
    expect(() => realtimeOriginOf("javascript:alert(1)")).toThrow();
    expect(() => realtimeOriginOf("not a url")).toThrow();
  });

  it("sends HSTS only in production", () => {
    const context = { requestId: "r", nonce: "n", clientIp: "x" };
    const names = (s: EdgeSettings) => securityHeaders(context, s).map(([name]) => name);
    expect(names(off)).not.toContain("Strict-Transport-Security");
    expect(names({ ...off, production: true })).toContain("Strict-Transport-Security");
    expect(names(off)).toEqual(
      expect.arrayContaining([
        "Content-Security-Policy",
        "X-Content-Type-Options",
        "Referrer-Policy",
        "Permissions-Policy",
        "X-Request-Id",
      ]),
    );
  });

  it("logs paths without query strings", () => {
    expect(logPath("/api/v1/me?email=someone@example.test")).toBe("/api/v1/me");
  });
});

describe("console guard", () => {
  it("scrubs query parameters and URL credentials from direct console output", () => {
    const written: string[] = [];
    const fake = {
      error: (line: string) => written.push(line),
      warn: (line: string) => written.push(line),
      info: (line: string) => written.push(line),
      log: (line: string) => written.push(line),
      debug: (line: string) => written.push(line),
    } as unknown as Console;
    installConsoleGuard(fake);
    const error = Object.assign(new Error('Failed query: select 1 where "token" = $1'), {
      params: ["fake-session-token-999"],
    });
    fake.error("# SERVER_ERROR: ", error);
    fake.warn("connecting to postgres://app:fake-pass-777@db.example/x");
    const output = written.join("\n");
    expect(output).toContain("SERVER_ERROR");
    expect(output).not.toContain("fake-session-token-999");
    expect(output).not.toContain("fake-pass-777");
  });
});
