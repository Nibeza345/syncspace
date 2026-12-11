import { expect, test } from "@playwright/test";
import { apiClient, newAccount, signUp } from "./support/clients";
import { MAIN_URL } from "./support/server";

/** Every state-changing endpoint of API.md §3 and §4.1, with a valid body. */
const STATE_CHANGING: { method: "POST" | "PATCH"; path: string; data: unknown }[] = [
  { method: "POST", path: "/api/auth/sign-up/email", data: newAccount("csrf") },
  {
    method: "POST",
    path: "/api/auth/sign-in/email",
    data: { email: "a@example.test", password: "fake-password-1" },
  },
  { method: "POST", path: "/api/auth/sign-out", data: {} },
  {
    method: "POST",
    path: "/api/auth/change-password",
    data: { currentPassword: "fake-password-1", newPassword: "fake-password-2" },
  },
  {
    method: "POST",
    path: "/api/auth/revoke-session",
    data: { sessionId: "0193a5b2-7c1e-7a10-9f6b-2f1d3c4b5a69" },
  },
  { method: "POST", path: "/api/auth/revoke-other-sessions", data: {} },
  { method: "PATCH", path: "/api/v1/me", data: { name: "Mallory" } },
];

const BAD_ORIGINS: { label: string; origin: string | null }[] = [
  { label: "missing", origin: null },
  { label: "foreign", origin: "https://evil.example" },
  { label: "null", origin: "null" },
  { label: "same host, other port", origin: "http://127.0.0.1:1" },
];

test.describe("Origin check (M1 criterion 7)", () => {
  for (const endpoint of STATE_CHANGING) {
    for (const bad of BAD_ORIGINS) {
      test(`${endpoint.method} ${endpoint.path} with ${bad.label} Origin → 403 CSRF_REJECTED`, async () => {
        // Signed in, so the only reason to refuse is the Origin.
        const client = await apiClient({ origin: null });
        const created = await client.post("/api/auth/sign-up/email", {
          data: newAccount("csrf-victim"),
          headers: { Origin: MAIN_URL },
        });
        expect(created.status()).toBe(200);
        const response = await client.fetch(endpoint.path, {
          method: endpoint.method,
          data: endpoint.data,
          ...(bad.origin === null ? {} : { headers: { Origin: bad.origin } }),
        });
        expect(response.status()).toBe(403);
        expect((await response.json()).error.code).toBe("CSRF_REJECTED");
        expect((await client.get("/api/v1/me")).status()).toBe(200);
      });
    }
  }
});

function expectSecurityHeaders(headers: Record<string, string>): string {
  const csp = headers["content-security-policy"] ?? "";
  const script = csp.split(";").find((d) => d.trim().startsWith("script-src")) ?? "";
  expect(script).toMatch(/'nonce-[A-Za-z0-9+/=]{20,}'/);
  expect(script).not.toContain("unsafe-inline");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(headers["permissions-policy"]).toContain("camera=()");
  expect(headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  // APP_ENV=test: HSTS is for production only.
  expect(headers["strict-transport-security"]).toBeUndefined();
  return /'nonce-([^']+)'/.exec(script)?.[1] ?? "";
}

test.describe("security headers and caching (M1 criterion 8)", () => {
  test("an /api/v1 route carries the security headers, X-Request-Id and private, no-store", async () => {
    const client = await apiClient();
    await signUp(client, newAccount("headers"));
    const response = await client.get("/api/v1/me");
    expect(response.status()).toBe(200);
    expectSecurityHeaders(response.headers());
    expect(response.headers()["cache-control"]).toBe("private, no-store");

    const unauthenticated = await (await apiClient()).get("/api/v1/me");
    expect(unauthenticated.headers()["cache-control"]).toBe("private, no-store");
    expectSecurityHeaders(unauthenticated.headers());
    expect((await unauthenticated.json()).error.requestId).toBe(
      unauthenticated.headers()["x-request-id"],
    );
  });

  test("a public page carries the headers and a fresh nonce on every request", async ({
    request,
  }) => {
    const first = await request.get("/");
    const second = await request.get("/");
    expect(first.status()).toBe(200);
    const a = expectSecurityHeaders(first.headers());
    const b = expectSecurityHeaders(second.headers());
    expect(a).not.toBe(b);
    // The nonce in the header is the one Next.js put on its scripts.
    expect(await first.text()).toContain(`nonce="${a}"`);
  });

  test("connect-src names self and exactly the configured gateway origin, on pages and API responses", async ({
    request,
  }) => {
    const gateway = new URL(process.env.E2E_REALTIME_URL ?? "");
    const expected = `connect-src 'self' ${gateway.protocol}//${gateway.host}`;
    for (const path of ["/", "/sign-in", "/api/health/live"]) {
      const csp = (await request.get(path)).headers()["content-security-policy"] ?? "";
      const connect = csp
        .split(";")
        .map((directive) => directive.trim())
        .find((directive) => directive.startsWith("connect-src"));
      expect(connect, path).toBe(expected);
      expect(connect).not.toContain("*");
    }
  });

  test("a client-supplied request ID is replaced unless it comes from the trusted proxy", async () => {
    // The main E2E server trusts the proxy, so a well-formed ID is kept there;
    // edge.unit.test.ts covers the untrusted case.
    const response = await (
      await apiClient()
    ).get("/api/health/live", {
      headers: { "X-Request-Id": "trusted-edge-1234" },
    });
    expect(response.headers()["x-request-id"]).toBe("trusted-edge-1234");
  });

  test("a second user never sees the first user's data", async () => {
    const alice = await apiClient();
    const bob = await apiClient();
    const aliceAccount = newAccount("alice");
    const bobAccount = newAccount("bob");
    await signUp(alice, aliceAccount);
    await signUp(bob, bobAccount);
    const a = await alice.get("/api/v1/me");
    const b = await bob.get("/api/v1/me");
    expect((await a.json()).data.user.email).toBe(aliceAccount.email);
    expect((await b.json()).data.user.email).toBe(bobAccount.email);
    for (const response of [a, b]) {
      expect(response.headers()["cache-control"]).toBe("private, no-store");
    }
    // A client with no cookie gets 401, not a cached copy.
    expect((await (await apiClient()).get("/api/v1/me")).status()).toBe(401);
  });
});
