import { createHash, randomUUID } from "node:crypto";
import { CLOSE_CODES, GATEWAY_LIMITS, TICKET } from "@syncspace/contracts";
import {
  type GatewayProcess,
  mintTicket,
  RealtimeTestClient,
  seedSession,
  type TestUser,
  uniqueTestIp,
  UpgradeRejectedError,
} from "@syncspace/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, sleep, until, userTopic, type World } from "./support.js";

/**
 * The handshake, the envelope and the limits of one connection
 * (REALTIME_PROTOCOL §2, §3, §5, §7, §8, §11) against a real gateway
 * process, PostgreSQL and Redis. ROADMAP M3 criterion 10 and the negative
 * handshake cases.
 */

let world: World;
let gateway: GatewayProcess;
let user: TestUser;

beforeAll(async () => {
  world = await createWorld();
  gateway = await world.gateway();
  user = await world.newUser("handshake");
});

afterAll(async () => {
  await world.close();
});

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** Sends `hello` and resolves with the close the gateway answered it with. */
async function helloClosed(ticket: string, versions = [1]): Promise<number> {
  const client = await gateway.connect();
  client.send("hello", {
    ticket,
    protocolVersions: versions,
    clientId: randomUUID(),
    client: "test-client/1.0.0",
  });
  return (await client.closed).code;
}

describe("handshake", () => {
  it("welcomes a valid ticket with the negotiated version, the user and the limits", async () => {
    const client = await gateway.connect();
    const welcome = await client.hello(await mintTicket(world.redis, user), [1, 2]);
    expect(welcome.v).toBe(1);
    expect(welcome.d).toMatchObject({
      protocolVersion: 1,
      userId: user.userId,
      heartbeatIntervalMs: GATEWAY_LIMITS.heartbeatIntervalMs,
      idleTimeoutMs: GATEWAY_LIMITS.idleTimeoutMs,
      limits: { maxFrameBytes: 16_384, maxSubscriptions: 500 },
    });
    expect(welcome.d.connectionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(Date.parse(String(welcome.d.sessionExpiresAt))).toBeGreaterThan(Date.now());
    const pong = await client.request("ping");
    expect(pong.t).toBe("pong");
    client.close();
    expect((await client.closed).code).toBe(1000);
  });

  it("criterion 10: a ticket cannot be used twice", async () => {
    const ticket = await mintTicket(world.redis, user);
    const first = await gateway.connect();
    await first.hello(ticket);
    expect(await helloClosed(ticket)).toBe(CLOSE_CODES.ticketInvalid);
    // The first connection is not affected by the replay.
    expect((await first.request("ping")).t).toBe("pong");
    first.close();
  });

  it("criterion 10: two connections racing for one ticket: exactly one is welcomed", async () => {
    const ticket = await mintTicket(world.redis, user);
    const clients = await Promise.all(Array.from({ length: 8 }, () => gateway.connect()));
    const outcomes = await Promise.all(
      clients.map(async (client) => {
        const welcomed = client.hello(ticket).then(
          () => "welcome",
          () => "refused",
        );
        return welcomed;
      }),
    );
    expect(outcomes.filter((outcome) => outcome === "welcome")).toHaveLength(1);
    for (const client of clients) client.terminate();
  });

  it("criterion 10: a ticket older than 30 s is rejected", async () => {
    // What makes a ticket expire is its Redis TTL. The real lifetime is
    // asserted on the key; the rejection is shown with a ticket whose
    // lifetime was shortened (a test-only option), so nobody waits 30 s.
    const real = await mintTicket(world.redis, user);
    const key = TICKET.keyPrefix + createHash("sha256").update(real).digest("hex");
    const ttl = await world.redis.pttl(key);
    expect(ttl).toBeGreaterThan(29_000);
    expect(ttl).toBeLessThanOrEqual(30_000);

    const short = await mintTicket(world.redis, user, { ttlMs: 250 });
    await sleep(400);
    expect(await helloClosed(short)).toBe(CLOSE_CODES.ticketInvalid);
  });

  it("stores only the SHA-256 of a ticket, with the user, session and audience", async () => {
    const ticket = await mintTicket(world.redis, user);
    expect(Buffer.from(ticket, "base64url")).toHaveLength(32);
    const key = TICKET.keyPrefix + createHash("sha256").update(ticket).digest("hex");
    const stored = await world.redis.get(key);
    expect(stored).not.toBeNull();
    expect(stored).not.toContain(ticket);
    expect(JSON.parse(String(stored))).toMatchObject({
      userId: user.userId,
      sessionId: user.sessionId,
      audience: "gateway",
    });
    expect(await world.redis.exists(TICKET.keyPrefix + ticket)).toBe(0);
  });

  it("criterion 10: a connection without hello is closed after 5 s (4002)", async () => {
    const started = Date.now();
    const client = await gateway.connect();
    const closed = await client.closed;
    const elapsed = Date.now() - started;
    expect(closed.code).toBe(CLOSE_CODES.helloTimeout);
    expect(elapsed).toBeGreaterThanOrEqual(4800);
    expect(elapsed).toBeLessThan(7000);
    expect(client.frames).toEqual([]);
  });

  it("rejects a ticket of the collab audience (4001) and consumes it", async () => {
    const ticket = await mintTicket(world.redis, user, {
      audience: "collab",
      documentId: randomUUID(),
    });
    expect(await helloClosed(ticket)).toBe(CLOSE_CODES.ticketInvalid);
    expect(await helloClosed(ticket)).toBe(CLOSE_CODES.ticketInvalid);
  });

  it("rejects an unknown ticket (4001)", async () => {
    expect(await helloClosed("A".repeat(43))).toBe(CLOSE_CODES.ticketInvalid);
  });

  it("refuses the upgrade from another Origin, and without one, with 403", async () => {
    for (const origin of ["https://evil.example.test", `${gateway.appOrigin}.evil.test`, null]) {
      const error = await rejection(() => gateway.connect({ origin }));
      expect(error).toBeInstanceOf(UpgradeRejectedError);
      expect((error as UpgradeRejectedError).status).toBe(403);
    }
  });

  it("answers 404 to an upgrade on any path but /ws", async () => {
    const error = await rejection(() =>
      RealtimeTestClient.connect(gateway.wsUrl.replace(/\/ws$/, "/collab"), {
        origin: gateway.appOrigin,
        ip: uniqueTestIp(),
      }),
    );
    expect((error as UpgradeRejectedError).status).toBe(404);
  });

  it("closes 4002 when the first frame is not hello, or is not JSON", async () => {
    const first = await gateway.connect();
    first.send("ping");
    expect((await first.closed).code).toBe(CLOSE_CODES.helloTimeout);
    const second = await gateway.connect();
    second.sendRaw("{not json");
    expect((await second.closed).code).toBe(CLOSE_CODES.helloTimeout);
  });

  it("answers UNSUPPORTED_VERSION and closes 4005 when no version is shared", async () => {
    const ticket = await mintTicket(world.redis, user);
    const client = await gateway.connect();
    const id = client.send("hello", {
      ticket,
      protocolVersions: [2, 3],
      clientId: randomUUID(),
      client: "test-client/1.0.0",
    });
    expect((await client.closed).code).toBe(CLOSE_CODES.unsupportedVersion);
    expect(client.frames).toHaveLength(1);
    expect(client.frames[0]).toMatchObject({
      t: "error",
      re: id,
      d: { code: "UNSUPPORTED_VERSION", retryable: false },
    });
    // The ticket was not spent on a connection that could not be made.
    const retry = await gateway.connect();
    expect((await retry.hello(ticket)).d.protocolVersion).toBe(1);
    retry.close();
  });

  it("closes 4003 when the ticket's session has expired or is gone", async () => {
    const expired: TestUser = {
      userId: user.userId,
      sessionId: await seedSession(world.pool, user.userId, -1000),
    };
    expect(await helloClosed(await mintTicket(world.redis, expired))).toBe(
      CLOSE_CODES.sessionEnded,
    );
    const gone: TestUser = {
      userId: user.userId,
      sessionId: await seedSession(world.pool, user.userId),
    };
    const ticket = await mintTicket(world.redis, gone);
    await world.pool.query("DELETE FROM sessions WHERE id = $1", [gone.sessionId]);
    expect(await helloClosed(ticket)).toBe(CLOSE_CODES.sessionEnded);
  });
});

describe("frames", () => {
  it("an oversized frame closes 4009 and never reaches the JSON parser", async () => {
    const client = await world.client(gateway, user);
    const before = client.frames.length;
    // Not JSON: had it been parsed, the answer would be an INVALID_FRAME error.
    client.sendRaw("x".repeat(GATEWAY_LIMITS.maxFrameBytes + 1));
    expect((await client.closed).code).toBe(CLOSE_CODES.frameTooLarge);
    expect(client.frames.slice(before)).toEqual([]);

    // Before `hello` too, and a frame of exactly the limit is accepted.
    const early = await gateway.connect();
    early.sendRaw("x".repeat(64 * 1024));
    expect((await early.closed).code).toBe(CLOSE_CODES.frameTooLarge);

    const exact = await world.client(gateway, user);
    exact.sendRaw("y".repeat(GATEWAY_LIMITS.maxFrameBytes));
    const answer = await exact.waitFor((frame) => frame.t === "error");
    expect(answer.d.code).toBe("INVALID_FRAME");
    exact.close();
  });

  it("malformed JSON is answered INVALID_FRAME; the third in a minute closes 4000", async () => {
    const client = await world.client(gateway, user);
    client.sendRaw("{not json");
    const first = await client.waitFor((frame) => frame.t === "error");
    expect(first.d).toMatchObject({ code: "INVALID_FRAME", retryable: false });
    expect((await client.request("ping")).t).toBe("pong");

    // A frame that is JSON but not an envelope, with its id echoed.
    const id = randomUUID();
    client.sendRaw(JSON.stringify({ v: 1, t: "subscribe", id, d: { topics: ["nonsense"] } }));
    const second = await client.waitFor((frame) => frame.re === id);
    expect(second.d.code).toBe("INVALID_FRAME");

    client.sendRaw("[]");
    expect((await client.closed).code).toBe(CLOSE_CODES.protocolError);
    expect(client.frames.filter((frame) => frame.t === "error")).toHaveLength(3);
  });

  it("an unknown event is answered UNKNOWN_EVENT and the connection stays open", async () => {
    const client = await world.client(gateway, user);
    for (const t of ["message.send", "typing.start", "presence.set", "welcome"]) {
      const answer = await client.request(t, { conversationId: randomUUID() });
      expect(answer.t).toBe("error");
      expect(answer.d).toMatchObject({ code: "UNKNOWN_EVENT", retryable: false });
    }
    // Unknown events are not strikes: the connection still works.
    expect((await client.request("ping")).t).toBe("pong");
    client.close();
  });

  it("a second hello and a binary frame are protocol errors", async () => {
    const client = await world.client(gateway, user);
    const again = await client.request("hello", {
      ticket: await mintTicket(world.redis, user),
      protocolVersions: [1],
      clientId: randomUUID(),
      client: "test-client/1.0.0",
    });
    expect(again.d.code).toBe("INVALID_FRAME");
    client.sendRaw(Buffer.from([1, 2, 3]), true);
    expect((await client.closed).code).toBe(CLOSE_CODES.protocolError);
  });

  it("another user's topic is NOT_FOUND and nothing published to it arrives", async () => {
    const other = await world.newUser("other");
    const client = await world.client(gateway, user);
    const results = await client.subscribe([userTopic(other.userId), userTopic(user.userId)]);
    expect(results).toEqual([
      { topic: userTopic(other.userId), ok: false, code: "NOT_FOUND" },
      { topic: userTopic(user.userId), ok: true },
    ]);
    const event = (to: string): string =>
      JSON.stringify({
        v: 1,
        t: "probe",
        ts: new Date().toISOString(),
        topic: userTopic(to),
        d: {},
      });
    await world.redis.publish(`rt:user:${other.userId}`, event(other.userId));
    await world.redis.publish(`rt:user:${user.userId}`, event(user.userId));
    await client.waitFor((frame) => frame.t === "probe");
    expect(client.frames.filter((frame) => frame.t === "probe")).toHaveLength(1);
    expect(client.onTopic(userTopic(other.userId))).toEqual([]);
    client.close();
  });
});

describe("limits", () => {
  it("over 30 frames in 10 s: RATE_LIMITED, and the third violation closes 4008", async () => {
    const client = await world.client(gateway, user);
    const pongs = (): number => client.frames.filter((frame) => frame.t === "pong").length;
    for (let sent = 0; sent < GATEWAY_LIMITS.framesPerWindow; sent += 1) client.send("ping");
    await until(() => pongs() === GATEWAY_LIMITS.framesPerWindow, 5000, "30 pongs");
    // The bucket is empty: these are refused unparsed, and the third closes.
    for (let sent = 0; sent < 3; sent += 1) client.send("ping");
    expect((await client.closed).code).toBe(CLOSE_CODES.rateLimitAbuse);
    expect(pongs()).toBe(GATEWAY_LIMITS.framesPerWindow);
    const refused = client.frames.filter((frame) => frame.t === "error");
    expect(refused).toHaveLength(2);
    expect(refused[0]?.d).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(refused[0]?.d.retryAfterMs).toBeGreaterThan(0);
  });

  it("the eleventh connection of one user closes the oldest with 4011", async () => {
    const many = await world.newUser("many");
    const clients: RealtimeTestClient[] = [];
    for (let opened = 0; opened < GATEWAY_LIMITS.maxConnectionsPerUser; opened += 1) {
      clients.push(await world.client(gateway, many));
    }
    const eleventh = await world.client(gateway, many);
    expect((await clients[0]?.closed)?.code).toBe(CLOSE_CODES.tooManyConnections);
    for (const client of [...clients.slice(1), eleventh]) {
      expect((await client.request("ping")).t).toBe("pong");
      client.close();
    }
  });

  it("the twenty-first upgrade in a minute from one IP gets 429", async () => {
    const ip = uniqueTestIp();
    for (let opened = 0; opened < GATEWAY_LIMITS.upgradesPerMinutePerIp; opened += 1) {
      (await gateway.connect({ ip })).terminate();
    }
    const error = await rejection(() => gateway.connect({ ip }));
    expect(error).toBeInstanceOf(UpgradeRejectedError);
    expect((error as UpgradeRejectedError).status).toBe(429);
    // Another address is not affected.
    (await gateway.connect()).terminate();
  });

  it("more than 200 topics in one subscribe frame is an invalid frame", async () => {
    const client = await world.client(gateway, user);
    const topics = Array.from({ length: 201 }, () => `conversation:${randomUUID()}`);
    const answer = await client.request("subscribe", { topics });
    expect(answer.d.code).toBe("INVALID_FRAME");
    client.close();
  });
});

describe("heartbeat", () => {
  let fast: GatewayProcess;

  beforeAll(async () => {
    // Test-only shortened timings; the protocol's are 60 s and 30 s.
    fast = await world.gateway({
      REALTIME_IDLE_TIMEOUT_MS: "1000",
      REALTIME_PING_INTERVAL_MS: "200",
    });
  });

  it("a connection that sends nothing for the idle timeout is closed 4004", async () => {
    const alive = await world.client(fast, user);
    const keepAlive = setInterval(() => alive.send("ping"), 250);
    try {
      // Taken before the quiet client's `hello`, the last frame it ever sends.
      const started = Date.now();
      const quiet = await world.client(fast, user);
      expect((await quiet.closed).code).toBe(CLOSE_CODES.heartbeatTimeout);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
      await sleep(600);
      expect(alive.isOpen).toBe(true);
      expect(alive.pingsReceived).toBeGreaterThan(0);
    } finally {
      clearInterval(keepAlive);
      alive.close();
    }
  });

  it("a socket that answers no protocol ping is terminated", async () => {
    const client = await RealtimeTestClient.connect(fast.wsUrl, {
      origin: fast.appOrigin,
      ip: uniqueTestIp(),
      autoPong: false,
    });
    await client.hello(await mintTicket(world.redis, user));
    const keepAlive = setInterval(() => client.send("ping"), 250);
    try {
      // Terminated, not closed: there is no close frame, so the code is 1006.
      expect((await client.closed).code).toBe(1006);
    } finally {
      clearInterval(keepAlive);
    }
  });
});
