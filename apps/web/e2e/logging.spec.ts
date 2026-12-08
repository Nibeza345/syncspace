import { expect, test } from "@playwright/test";
import { UNREACHABLE } from "@syncspace/testing";
import {
  apiClient,
  newAccount,
  newPassword,
  SESSION_COOKIE,
  sessionTokenOf,
  signIn,
  signUp,
} from "./support/clients";
import { E2E_AUTH_SECRET, startWebServer, type WebServer } from "./support/server";

/**
 * M1 criterion 9: passwords, cookies, session credentials and the auth
 * secret never appear in logs, including when a request fails inside the
 * server. Two servers are captured: a healthy one, and one whose database is
 * unreachable so that sign-in fails with a server error while holding the
 * password.
 */
test.describe("log capture", () => {
  let healthy: WebServer;
  let broken: WebServer;

  test.beforeAll(async () => {
    [healthy, broken] = await Promise.all([
      startWebServer({ databaseUrl: process.env.E2E_DATABASE_URL ?? "", trustProxy: true }),
      startWebServer({ databaseUrl: UNREACHABLE.postgresUrl, trustProxy: true }),
    ]);
  });
  test.afterAll(async () => Promise.all([healthy.stop(), broken.stop()]));

  test("no password, cookie, session credential or secret is ever logged", async () => {
    const account = newAccount("logs");
    const secrets: string[] = [account.password, E2E_AUTH_SECRET];

    const client = await apiClient({ baseURL: healthy.url });
    const created = await signUp(client, account);
    expect(created.status()).toBe(200);
    for (const cookie of created
      .headersArray()
      .filter((h) => h.name.toLowerCase() === "set-cookie")) {
      const value = cookie.value.split(";")[0]?.split("=").slice(1).join("=") ?? "";
      secrets.push(decodeURIComponent(value), value.split(".")[0] ?? "");
    }

    const second = await apiClient({ baseURL: healthy.url });
    expect((await signIn(second, account)).status()).toBe(200);
    const wrongPassword = newPassword();
    secrets.push(wrongPassword);
    expect(
      (
        await signIn(await apiClient({ baseURL: healthy.url }), {
          ...account,
          password: wrongPassword,
        })
      ).status(),
    ).toBe(401);

    expect((await second.get("/api/auth/list-sessions")).status()).toBe(200);
    const secondToken = await sessionTokenOf(second);
    secrets.push(secondToken);

    const nextPassword = newPassword();
    secrets.push(nextPassword);
    const changed = await second.post("/api/auth/change-password", {
      data: { currentPassword: account.password, newPassword: nextPassword },
    });
    expect(changed.status()).toBe(200);

    // A forced server error while the request carries a password and a cookie.
    const failing = await apiClient({ baseURL: broken.url });
    const failed = await failing.post("/api/auth/sign-in/email", {
      data: { email: account.email, password: account.password },
      headers: { Cookie: `${SESSION_COOKIE}=${secondToken}.fake-signature` },
    });
    expect(failed.status()).toBe(500);
    const errorBody = (await failed.json()) as { error: { code: string; message: string } };
    expect(errorBody.error).toMatchObject({ code: "INTERNAL", message: "Something went wrong." });
    expect(JSON.stringify(errorBody)).not.toMatch(/at \w|ECONNREFUSED|postgres/i);

    // Give the access-log lines time to flush.
    await expect
      .poll(() => broken.process.logs().some((l) => l.path === "/api/auth/sign-in/email"))
      .toBe(true);
    // Sign-up, sign-in, failed sign-in, list sessions, change password.
    const output = healthy.process.output() + broken.process.output();
    expect(healthy.process.logs().filter((l) => l.msg === "request").length).toBe(5);
    expect(broken.process.logs().some((l) => l.level === "error")).toBe(true);
    // Every line written during a request carries its request ID.
    for (const line of healthy.process.logs().filter((l) => l.msg === "request")) {
      expect(line.requestId).toEqual(expect.any(String));
    }
    for (const secret of secrets.filter((s) => s.length >= 8)) {
      expect(output, "a secret value appeared in the logs").not.toContain(secret);
    }
    expect(output).not.toContain(account.email);
  });
});
