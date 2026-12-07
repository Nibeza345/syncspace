import { expect, test } from "@playwright/test";
import { UNREACHABLE } from "@syncspace/testing";
import { apiClient, newPassword, signIn, uniqueEmail, uniqueIp } from "./support/clients";
import { startWebServer, type WebServer } from "./support/server";

/** Six sign-in attempts from one client, each for a different (unknown) email. */
async function sixSignIns(baseURL: string | undefined, ipFor: (attempt: number) => string) {
  const statuses: number[] = [];
  let last;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const client = await apiClient({
      ...(baseURL === undefined ? {} : { baseURL }),
      ip: ipFor(attempt),
    });
    last = await signIn(client, { email: uniqueEmail("rl"), password: newPassword() });
    statuses.push(last.status());
  }
  return { statuses, last: last! };
}

test.describe("rate limits (API.md §6)", () => {
  test("the sixth sign-in from one IP within a minute is 429 with Retry-After (M1 criterion 4)", async () => {
    const ip = uniqueIp();
    const { statuses, last } = await sixSignIns(undefined, () => ip);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    expect(Number(last.headers()["retry-after"])).toBeGreaterThan(0);
    expect(last.headers()["ratelimit-remaining"]).toBe("0");
    expect((await last.json()).error.code).toBe("RATE_LIMITED");
    // Another IP is unaffected.
    const other = await signIn(await apiClient(), {
      email: uniqueEmail("rl"),
      password: newPassword(),
    });
    expect(other.status()).toBe(401);
  });

  test("ten failed sign-ins for one email from many IPs: the eleventh is 429", async () => {
    const email = uniqueEmail("rl-email");
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await signIn(await apiClient(), { email, password: newPassword() });
      statuses.push(response.status());
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  test.describe("without a trusted proxy", () => {
    let server: WebServer;
    test.beforeAll(async () => {
      server = await startWebServer({
        databaseUrl: process.env.E2E_DATABASE_URL ?? "",
        trustProxy: false,
      });
    });
    test.afterAll(async () => server.stop());

    test("a spoofed X-Forwarded-For does not get around the per-IP limit", async () => {
      // Every attempt claims a different client IP; the server uses the socket.
      const { statuses, last } = await sixSignIns(server.url, () => uniqueIp());
      // At most five attempts pass (fewer if an earlier run used this socket
      // address within the window), and the sixth is refused.
      expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5);
      expect(statuses[5]).toBe(429);
      expect(Number(last.headers()["retry-after"])).toBeGreaterThan(0);
    });
  });

  test.describe("with Redis unreachable", () => {
    let server: WebServer;
    test.beforeAll(async () => {
      server = await startWebServer({
        databaseUrl: process.env.E2E_DATABASE_URL ?? "",
        redisUrl: UNREACHABLE.redisUrl,
        trustProxy: true,
      });
    });
    test.afterAll(async () => server.stop());

    test("the in-memory fallback still limits (fail-safe, not fail-open)", async () => {
      const ip = uniqueIp();
      const { statuses, last } = await sixSignIns(server.url, () => ip);
      expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
      expect(Number(last.headers()["retry-after"])).toBeGreaterThan(0);
      expect(
        server.process.logs().some((l) => l.msg === "rate limiter using in-memory fallback"),
      ).toBe(true);
    });
  });
});
