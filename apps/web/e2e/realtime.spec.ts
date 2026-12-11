import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { closeRedisClient, createRedisClient, waitForRedis } from "@syncspace/bus";
import {
  getTestEnv,
  RealtimeTestClient,
  UNREACHABLE,
  UpgradeRejectedError,
} from "@syncspace/testing";
import {
  apiClient,
  createTenant,
  errorWithoutRequestId,
  sessionTokenOf,
  signedInUser,
  signIn,
  uniqueIp,
} from "./support/clients";
import { seedMember } from "./support/db";
import { openSocket, requestTicket } from "./support/realtime";
import { MAIN_URL, startWebServer, type WebServer } from "./support/server";

/**
 * Realtime end to end: `web` (built, behind its custom server), a realtime
 * gateway process, PostgreSQL and Redis. The ticket endpoint (API.md §4.9),
 * delivery of messages sent through the REST API, and session revocation
 * through the auth endpoints (REALTIME_PROTOCOL §2, §6.5, §9). The socket
 * side is the Node test client; the browser client arrives in M3c.
 */

const TICKETS = "/api/v1/realtime/tickets";

test.describe("POST /realtime/tickets", () => {
  test("needs a session (401) and the app's Origin (403)", async () => {
    const anonymous = await apiClient();
    const unauthenticated = await anonymous.post(TICKETS, { data: { audience: "gateway" } });
    expect(unauthenticated.status()).toBe(401);
    expect((await unauthenticated.json()).error.code).toBe("UNAUTHENTICATED");

    const user = await signedInUser("ticket-origin");
    for (const origin of ["https://evil.example.test", undefined]) {
      const response = await user.client.fetch(TICKETS, {
        method: "POST",
        data: { audience: "gateway" },
        headers: origin === undefined ? { Origin: "null" } : { Origin: origin },
      });
      expect(response.status()).toBe(403);
      expect((await response.json()).error.code).toBe("CSRF_REJECTED");
    }
  });

  test("issues a 32-byte ticket for 30 s with the gateway URL; Redis holds only its SHA-256 with user, session and audience", async () => {
    const user = await signedInUser("ticket");
    const before = Date.now();
    const response = await user.client.post(TICKETS, { data: { audience: "gateway" } });
    expect(response.status()).toBe(201);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
    const { data } = (await response.json()) as {
      data: { ticket: string; expiresAt: string; url: string };
    };
    expect(Object.keys(data).sort()).toEqual(["expiresAt", "ticket", "url"]);
    expect(Buffer.from(data.ticket, "base64url")).toHaveLength(32);
    expect(data.url).toBe(process.env.E2E_REALTIME_URL);
    const lifetime = Date.parse(data.expiresAt) - before;
    expect(lifetime).toBeGreaterThan(29_000);
    expect(lifetime).toBeLessThanOrEqual(31_000);

    const sessions = (await (await user.client.get("/api/auth/list-sessions")).json()) as {
      id: string;
    }[];
    const redis = createRedisClient({ url: getTestEnv().redisUrl, connectionName: "e2e-ticket" });
    try {
      await waitForRedis(redis);
      const key = `rt:ticket:${createHash("sha256").update(data.ticket).digest("hex")}`;
      const stored = await redis.get(key);
      expect(stored).not.toBeNull();
      expect(stored).not.toContain(data.ticket);
      expect(stored).not.toContain(await sessionTokenOf(user.client));
      const record = JSON.parse(String(stored)) as Record<string, unknown>;
      expect(Object.keys(record).sort()).toEqual(["audience", "issuedAt", "sessionId", "userId"]);
      expect(record).toMatchObject({
        userId: user.userId,
        sessionId: sessions[0]?.id,
        audience: "gateway",
      });
      const ttl = await redis.pttl(key);
      expect(ttl).toBeGreaterThan(28_000);
      expect(ttl).toBeLessThanOrEqual(30_000);
      expect(await redis.exists(`rt:ticket:${data.ticket}`)).toBe(0);
    } finally {
      await closeRedisClient(redis);
    }
  });

  test("refuses the collab audience and any other body with 422", async () => {
    const user = await signedInUser("ticket-audience");
    for (const body of [
      { audience: "collab", documentId: randomUUID() },
      { audience: "collab" },
      { audience: "gateway", documentId: randomUUID() },
      { audience: "admin" },
      {},
    ]) {
      const response = await user.client.post(TICKETS, { data: body });
      expect(response.status(), JSON.stringify(body)).toBe(422);
      expect((await response.json()).error.code).toBe("VALIDATION_FAILED");
    }
  });

  test("the thirty-first ticket in a minute is rate limited (ticket class)", async () => {
    const user = await signedInUser("ticket-rate");
    // A fresh user has an empty previous window, so the burst is counted exactly.
    const responses = await Promise.all(
      Array.from({ length: 31 }, () =>
        user.client.post(TICKETS, { data: { audience: "gateway" } }),
      ),
    );
    const statuses = responses.map((response) => response.status());
    expect(statuses.filter((status) => status === 201)).toHaveLength(30);
    const limited = responses.find((response) => response.status() === 429);
    if (limited === undefined) throw new Error("no rate-limited response");
    expect((await limited.json()).error.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers()["retry-after"])).toBeGreaterThan(0);
    expect(limited.headers()["ratelimit-limit"]).toBe("30");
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

    test("answers 503 UNAVAILABLE and nothing about why", async () => {
      // Sessions live in PostgreSQL, so signing in works without Redis.
      const user = await signedInUser("ticket-redis");
      const client = await apiClient({ baseURL: server.url });
      expect((await signIn(client, user.account)).status()).toBe(200);
      const response = await client.post(TICKETS, { data: { audience: "gateway" } });
      expect(response.status()).toBe(503);
      expect(await errorWithoutRequestId(response)).toEqual({
        code: "UNAVAILABLE",
        message: "Realtime connections are unavailable right now.",
      });
      expect(await response.text()).not.toMatch(/redis|ECONNREFUSED|127\.0\.0\.1/i);
    });
  });
});

test.describe("connecting with a ticket", () => {
  test("a ticket from the endpoint opens one authenticated connection, from the app's origin only", async () => {
    const user = await signedInUser("connect");
    const issued = await requestTicket(user.client);

    const foreign = await RealtimeTestClient.connect(issued.url, {
      origin: "https://evil.example.test",
      ip: uniqueIp(),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(foreign).toBeInstanceOf(UpgradeRejectedError);
    expect((foreign as UpgradeRejectedError).status).toBe(403);

    const socket = await RealtimeTestClient.connect(issued.url, {
      origin: MAIN_URL,
      ip: uniqueIp(),
    });
    const welcome = await socket.hello(issued.ticket);
    expect(welcome.d).toMatchObject({ protocolVersion: 1, userId: user.userId });

    // The same ticket again: refused, and the first connection is unaffected.
    const replay = await RealtimeTestClient.connect(issued.url, {
      origin: MAIN_URL,
      ip: uniqueIp(),
    });
    replay.send("hello", {
      ticket: issued.ticket,
      protocolVersions: [1],
      clientId: randomUUID(),
      client: "e2e/1.0.0",
    });
    expect((await replay.closed).code).toBe(4001);
    expect((await socket.request("ping")).t).toBe("pong");
    socket.close();
  });
});

test.describe("delivery of messages sent through the REST API", () => {
  test("delivery: two clients receive 200 interleaved messages sent through the REST API in the same sequence order", async () => {
    test.setTimeout(120_000);
    // The `message` class allows 20 sends per 10 s per user, so the 200
    // messages come from ten members sending 20 each.
    const SENDERS = 10;
    const EACH = 20;
    const owner = await signedInUser("rt-owner");
    const tenant = await createTenant(owner.client);
    const senders = await Promise.all(
      Array.from({ length: SENDERS }, (_, index) => signedInUser(`rt-sender-${index}`)),
    );
    for (const sender of senders) {
      await seedMember(tenant.organizationId, tenant.workspaceId, sender.userId, "member");
    }
    const created = await owner.client.post(`/api/v1/workspaces/${tenant.workspaceId}/channels`, {
      data: { name: "interleaved", visibility: "private" },
    });
    expect(created.status()).toBe(201);
    const channelId = ((await created.json()) as { data: { id: string } }).data.id;
    const added = await owner.client.post(`/api/v1/conversations/${channelId}/members`, {
      data: { userIds: senders.map((sender) => sender.userId) },
    });
    expect(added.status()).toBe(200);

    const topic = `conversation:${channelId}`;
    const first = await openSocket(owner.client);
    const second = await openSocket(senders[0]?.client ?? owner.client);
    for (const { socket } of [first, second]) {
      expect(await socket.subscribe([topic])).toEqual([{ topic, ok: true, lastSequence: 0 }]);
    }

    // Ten members send at once, each one message after another: ten requests
    // in flight at any moment, interleaved by the conversation's row lock.
    // (All 200 at once would overflow `web`'s admission queue and be answered
    // 503 with Retry-After, which is `web`'s capacity, not the gateway's; that
    // burst is tested in messaging-api.spec.ts.)
    const responses = (
      await Promise.all(
        senders.map(async (sender, index) => {
          const own = [];
          for (let n = 0; n < EACH; n += 1) {
            own.push(
              await sender.client.post(`/api/v1/conversations/${channelId}/messages`, {
                data: { clientMessageId: randomUUID(), body: `sender ${index} message ${n}` },
              }),
            );
          }
          return own;
        }),
      )
    ).flat();
    expect(responses.map((response) => response.status())).toEqual(
      Array.from({ length: SENDERS * EACH }, () => 201),
    );
    const sent = new Map<number, string>();
    for (const response of responses) {
      const { data } = (await response.json()) as { data: { id: string; sequence: number } };
      sent.set(data.sequence, data.id);
    }
    const expected = Array.from({ length: SENDERS * EACH }, (_, index) => index + 1);
    expect([...sent.keys()].sort((a, b) => a - b)).toEqual(expected);

    const events = (socket: RealtimeTestClient) =>
      socket.onTopic(topic).filter((frame) => frame.t === "message.created");
    for (const { socket } of [first, second]) {
      await expect.poll(() => events(socket).length, { timeout: 30_000 }).toBe(SENDERS * EACH);
      // In sequence order, and each event is the message the API returned for it.
      expect(events(socket).map((frame) => frame.seq)).toEqual(expected);
      expect(events(socket).map((frame) => (frame.d.message as { id: string }).id)).toEqual(
        expected.map((sequence) => sent.get(sequence)),
      );
    }
    first.socket.close();
    second.socket.close();
  });
});

test.describe("session revocation through the auth endpoints", () => {
  test("criterion 12: sign-out closes that session's sockets with 4003; the user's other session stays connected", async () => {
    const user = await signedInUser("rt-signout");
    const other = await apiClient();
    expect((await signIn(other, user.account)).status()).toBe(200);
    const mine = [await openSocket(user.client), await openSocket(user.client)];
    const theirs = await openSocket(other);

    const started = Date.now();
    expect((await user.client.post("/api/auth/sign-out")).status()).toBe(200);
    for (const { socket } of mine) {
      expect((await socket.closed).code).toBe(4003);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(socket.frames.at(-1)).toMatchObject({
        t: "session.expired",
        topic: `user:${user.userId}`,
        d: { reason: "revoked" },
      });
    }
    expect((await theirs.socket.request("ping")).t).toBe("pong");
    // The signed-out browser cannot get another ticket.
    const again = await user.client.post("/api/v1/realtime/tickets", {
      data: { audience: "gateway" },
    });
    expect(again.status()).toBe(401);
    theirs.socket.close();
  });

  test("criterion 12: revoking another session, and revoking all others, closes exactly those sockets with 4003", async () => {
    const user = await signedInUser("rt-revoke");
    const second = await apiClient();
    const third = await apiClient();
    expect((await signIn(second, user.account)).status()).toBe(200);
    expect((await signIn(third, user.account)).status()).toBe(200);
    const own = await openSocket(user.client);
    const onSecond = await openSocket(second);
    const onThird = await openSocket(third);

    const secondSession = (
      (await (await second.get("/api/auth/get-session")).json()) as { session: { id: string } }
    ).session.id;
    const revoked = await user.client.post("/api/auth/revoke-session", {
      data: { sessionId: secondSession },
    });
    expect(revoked.status()).toBe(200);
    expect((await onSecond.socket.closed).code).toBe(4003);
    expect(onSecond.socket.frames.at(-1)?.d).toEqual({ reason: "revoked" });
    expect((await onThird.socket.request("ping")).t).toBe("pong");

    expect((await user.client.post("/api/auth/revoke-other-sessions")).status()).toBe(200);
    expect((await onThird.socket.closed).code).toBe(4003);
    expect((await own.socket.request("ping")).t).toBe("pong");
    own.socket.close();
  });

  test("criterion 12: a password change closes every socket of the user with 4003 (password_changed); the new session connects", async () => {
    const user = await signedInUser("rt-password");
    const elsewhere = await apiClient();
    expect((await signIn(elsewhere, user.account)).status()).toBe(200);
    const here = await openSocket(user.client);
    const there = await openSocket(elsewhere);

    const changed = await user.client.post("/api/auth/change-password", {
      data: { currentPassword: user.account.password, newPassword: `fake-new-${randomUUID()}` },
    });
    expect(changed.status()).toBe(200);
    for (const { socket } of [here, there]) {
      expect((await socket.closed).code).toBe(4003);
      expect(socket.frames.at(-1)?.d).toEqual({ reason: "password_changed" });
    }
    // The browser that changed the password holds the new session: a ticket
    // request succeeds and the connection is made again (§7, close 4003).
    const reconnected = await openSocket(user.client);
    expect(reconnected.welcome.d.userId).toBe(user.userId);
    reconnected.socket.close();
    // The other browser's session is gone.
    const refused = await elsewhere.post("/api/v1/realtime/tickets", {
      data: { audience: "gateway" },
    });
    expect(refused.status()).toBe(401);
  });
});
