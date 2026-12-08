import { expect, test } from "@playwright/test";
import {
  apiClient,
  browserContext,
  errorWithoutRequestId,
  newAccount,
  newPassword,
  SESSION_COOKIE,
  sessionTokenOf,
  signIn,
  signUp,
  uniqueIp,
} from "./support/clients";
import { MAIN_URL } from "./support/server";

test.describe("identity API (FR-001 – FR-005)", () => {
  test("sign-up signs the user in; sign-out ends the session (M1 criterion 2, API part)", async () => {
    const client = await apiClient();
    const account = newAccount("signup");
    const created = await signUp(client, { ...account, email: account.email.toUpperCase() });
    expect(created.status()).toBe(200);
    const body = (await created.json()) as { user: { email: string }; token?: unknown };
    expect(body.user.email).toBe(account.email); // stored lowercased
    expect(body).not.toHaveProperty("token"); // the credential stays in the cookie

    const me = await client.get("/api/v1/me");
    expect(me.status()).toBe(200);
    expect(await me.json()).toMatchObject({
      data: {
        user: { email: account.email, name: account.name },
        organizations: [],
        workspaces: [],
      },
    });

    expect((await client.post("/api/auth/sign-out")).status()).toBe(200);
    const after = await client.get("/api/v1/me");
    expect(after.status()).toBe(401);
    expect((await after.json()).error.code).toBe("UNAUTHENTICATED");
  });

  test("sign-in is case-insensitive on the email", async () => {
    const account = newAccount("case");
    await signUp(await apiClient(), account);
    const client = await apiClient();
    const response = await signIn(client, { ...account, email: account.email.toUpperCase() });
    expect(response.status()).toBe(200);
    expect(await response.json()).not.toHaveProperty("token");
  });

  test("wrong password and unknown email are indistinguishable (M1 criterion 3)", async () => {
    const account = newAccount("enum");
    await signUp(await apiClient(), account);
    const wrong = await signIn(await apiClient(), {
      email: account.email,
      password: newPassword(),
    });
    const unknown = await signIn(await apiClient(), {
      email: newAccount("nobody").email,
      password: newPassword(),
    });
    expect(wrong.status()).toBe(401);
    expect(unknown.status()).toBe(401);
    expect(await errorWithoutRequestId(wrong)).toEqual(await errorWithoutRequestId(unknown));
    expect(await errorWithoutRequestId(wrong)).toEqual({
      code: "UNAUTHENTICATED",
      message: "Email or password is incorrect.",
    });
  });

  test("passwords must be 10 to 128 characters, with no composition rules", async () => {
    const client = await apiClient();
    const short = await signUp(client, { ...newAccount("short"), password: "123456789" });
    expect(short.status()).toBe(422);
    expect((await short.json()).error.details.fields).toHaveProperty("password");
    const long = await signUp(client, { ...newAccount("long"), password: "x".repeat(129) });
    expect(long.status()).toBe(422);
    const simple = await signUp(await apiClient(), {
      ...newAccount("simple"),
      password: "aaaaaaaaaa",
    });
    expect(simple.status()).toBe(200);
  });

  test("20 parallel sign-ups with one email create one user and 19 identical conflicts", async () => {
    const account = newAccount("race");
    const variants = Array.from({ length: 20 }, (_, i) => ({
      ...account,
      email: i % 2 === 0 ? account.email : account.email.toUpperCase(),
    }));
    // Separate client IPs, so the per-IP sign-up limit is not what decides.
    const clients = await Promise.all(variants.map(() => apiClient({ ip: uniqueIp() })));
    const responses = await Promise.all(variants.map((body, i) => signUp(clients[i]!, body)));
    const statuses = responses.map((r) => r.status());
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(19);
    const conflicts = await Promise.all(
      responses.filter((r) => r.status() === 409).map(errorWithoutRequestId),
    );
    expect(new Set(conflicts.map((c) => JSON.stringify(c))).size).toBe(1);
    expect(conflicts[0]).toEqual({
      code: "CONFLICT",
      message: "An account with this email address already exists.",
    });
  });

  test("PATCH /me renames the user and validates the name", async () => {
    const client = await apiClient();
    await signUp(client, newAccount("rename"));
    const ok = await client.patch("/api/v1/me", { data: { name: "  New Name  " } });
    expect(ok.status()).toBe(200);
    expect((await ok.json()).data.name).toBe("New Name");
    expect((await (await client.get("/api/v1/me")).json()).data.user.name).toBe("New Name");

    const empty = await client.patch("/api/v1/me", { data: { name: "" } });
    expect(empty.status()).toBe(422);
    const extra = await client.patch("/api/v1/me", {
      data: { name: "A", email: "x@example.test" },
    });
    expect(extra.status()).toBe(422);
    expect((await extra.json()).error.details.fields).toHaveProperty("email");
    const notJson = await client.patch("/api/v1/me", {
      headers: { "Content-Type": "text/plain" },
      data: "name=A",
    });
    expect(notJson.status()).toBe(400);
    const huge = await client.patch("/api/v1/me", { data: { name: "x".repeat(70 * 1024) } });
    expect(huge.status()).toBe(413);
    expect((await huge.json()).error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  test("only the documented /api/auth endpoints exist", async () => {
    const client = await apiClient();
    for (const path of ["/api/auth/delete-user", "/api/auth/update-user", "/api/auth/ok"]) {
      const response = await client.post(path, { data: {} });
      expect(response.status(), path).toBe(404);
      expect((await response.json()).error.code).toBe("NOT_FOUND");
    }
    expect((await client.get("/api/v1/does-not-exist")).status()).toBe(404);
  });

  test("revoking a session from a second browser context signs the first out (M1 criterion 5)", async ({
    browser,
  }) => {
    const account = newAccount("revoke");
    const first = await browserContext(browser);
    const second = await browserContext(browser);
    const origin = { headers: { Origin: MAIN_URL } };
    expect(
      (await first.request.post("/api/auth/sign-up/email", { ...origin, data: account })).status(),
    ).toBe(200);
    expect(
      (
        await second.request.post("/api/auth/sign-in/email", {
          ...origin,
          data: { email: account.email, password: account.password },
        })
      ).status(),
    ).toBe(200);

    const own = (await (await second.request.get("/api/auth/get-session")).json()) as {
      session: { id: string };
    };
    const sessions = (await (await second.request.get("/api/auth/list-sessions")).json()) as {
      id: string;
    }[];
    expect(sessions).toHaveLength(2);
    const other = sessions.find((s) => s.id !== own.session.id);
    expect(other).toBeDefined();

    const revoked = await second.request.post("/api/auth/revoke-session", {
      ...origin,
      data: { sessionId: other?.id },
    });
    expect(revoked.status()).toBe(200);
    expect((await first.request.get("/api/v1/me")).status()).toBe(401);
    expect((await second.request.get("/api/v1/me")).status()).toBe(200);
  });

  test("another user's session and an unknown session ID both give the same 404", async () => {
    const victim = await apiClient();
    await signUp(victim, newAccount("victim"));
    const victimSessionId = (
      (await (await victim.get("/api/auth/get-session")).json()) as {
        session: { id: string };
      }
    ).session.id;
    const attacker = await apiClient();
    await signUp(attacker, newAccount("attacker"));
    const foreign = await attacker.post("/api/auth/revoke-session", {
      data: { sessionId: victimSessionId },
    });
    const unknown = await attacker.post("/api/auth/revoke-session", {
      data: { sessionId: "0193a5b2-7c1e-7a10-9f6b-2f1d3c4b5a69" },
    });
    expect(foreign.status()).toBe(404);
    expect(unknown.status()).toBe(404);
    expect(await errorWithoutRequestId(foreign)).toEqual(await errorWithoutRequestId(unknown));
    expect((await victim.get("/api/v1/me")).status()).toBe(200);
    // The old credential-based body is rejected.
    const legacy = await attacker.post("/api/auth/revoke-session", {
      data: { token: "fake-token" },
    });
    expect(legacy.status()).toBe(422);
  });

  test("changing the password signs out every other session (M1 criterion 6)", async ({
    browser,
  }) => {
    const account = newAccount("chpw");
    const first = await browserContext(browser);
    const second = await browserContext(browser);
    const origin = { headers: { Origin: MAIN_URL } };
    await first.request.post("/api/auth/sign-up/email", { ...origin, data: account });
    await second.request.post("/api/auth/sign-in/email", {
      ...origin,
      data: { email: account.email, password: account.password },
    });

    const wrong = await second.request.post("/api/auth/change-password", {
      ...origin,
      data: { currentPassword: newPassword(), newPassword: newPassword() },
    });
    expect(wrong.status()).toBe(422);
    expect((await wrong.json()).error.details.fields).toHaveProperty("currentPassword");

    const next = newPassword();
    const changed = await second.request.post("/api/auth/change-password", {
      ...origin,
      data: { currentPassword: account.password, newPassword: next, revokeOtherSessions: true },
    });
    expect(changed.status()).toBe(200);
    expect(await changed.json()).not.toHaveProperty("token");

    expect((await first.request.get("/api/v1/me")).status()).toBe(401);
    expect((await second.request.get("/api/v1/me")).status()).toBe(200);
    expect((await signIn(await apiClient(), { ...account, password: next })).status()).toBe(200);
    expect((await signIn(await apiClient(), account)).status()).toBe(401);
  });

  test("revokeOtherSessions cannot be turned off", async () => {
    const client = await apiClient();
    const account = newAccount("chpw-false");
    await signUp(client, account);
    const response = await client.post("/api/auth/change-password", {
      data: {
        currentPassword: account.password,
        newPassword: newPassword(),
        revokeOtherSessions: false,
      },
    });
    expect(response.status()).toBe(422);
  });

  test("a session token alone, without the cookie signature, is not accepted (R-2)", async () => {
    const owner = await apiClient();
    await signUp(owner, newAccount("r2"));
    const token = await sessionTokenOf(owner);
    for (const cookie of [
      `${SESSION_COOKIE}=${token}`,
      `${SESSION_COOKIE}=${token}.fake-signature-0000000000000000000000000000`,
    ]) {
      const thief = await apiClient();
      const response = await thief.get("/api/v1/me", { headers: { Cookie: cookie } });
      expect(response.status()).toBe(401);
    }
    expect((await owner.get("/api/v1/me")).status()).toBe(200);
  });
});
