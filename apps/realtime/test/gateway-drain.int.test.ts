import { randomUUID } from "node:crypto";
import { CLOSE_CODES } from "@syncspace/contracts";
import { mintTicket, UpgradeRejectedError } from "@syncspace/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  conversationTopic,
  createWorld,
  sleep,
  type Tenant,
  until,
  type World,
} from "./support.js";

/**
 * Graceful drain (REALTIME_PROTOCOL §8) and what the gateway writes to its
 * logs and metrics (ARCHITECTURE §11), against real gateway processes.
 */

let world: World;
let tenant: Tenant;

beforeAll(async () => {
  world = await createWorld();
  tenant = await world.newTenant();
});

afterAll(async () => {
  await world.close();
});

describe("graceful drain", () => {
  it("graceful drain: clients receive server.draining, then close 1001, and the process exits 0", async () => {
    const gateway = await world.gateway({
      REALTIME_DRAIN_WAIT_MS: "1500",
      SHUTDOWN_TIMEOUT_MS: "8000",
    });
    const topic = conversationTopic(tenant.generalId);
    const stays = await world.client(gateway, tenant.owner, [topic]);
    const leaves = await world.client(gateway, tenant.owner, [topic]);
    const handshaking = await gateway.connect();

    const started = Date.now();
    const exited = gateway.process.shutdown(8000);
    for (const client of [stays, leaves]) {
      const draining = await client.waitFor((frame) => frame.t === "server.draining", 3000);
      expect(draining.d).toEqual({ reconnectAfterMs: 1500 });
      expect(draining.topic).toBeUndefined();
    }
    // A client that follows the protocol leaves by itself.
    leaves.close();
    expect((await leaves.closed).code).toBe(1000);

    // While draining: not ready, and no new connection is accepted.
    expect((await fetch(`${gateway.privateUrl}/readyz`)).status).toBe(503);
    const refused = await gateway.connect().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(UpgradeRejectedError);
    expect((refused as UpgradeRejectedError).status).toBe(503);
    // Events still flow during the wait.
    const sent = await world.say(tenant.owner, tenant.generalId, "during the drain");
    await stays.waitFor((frame) => frame.seq === sent.sequence);

    // Whoever is left is closed with 1001, handshakes included.
    expect((await stays.closed).code).toBe(CLOSE_CODES.goingAway);
    expect((await handshaking.closed).code).toBe(CLOSE_CODES.goingAway);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400);
    expect(await exited).toBe(0);
    expect(Date.now() - started).toBeLessThan(8000);

    const messages = gateway.process.logs().map((line) => line.msg);
    expect(messages).toContain("draining");
    expect(messages).toContain("shutdown complete");
    expect(messages).not.toContain("shutdown timed out");
  });
});

describe("logs and metrics", () => {
  it("log lines of a connection carry its ID and the user ID; tickets and message bodies are never logged", async () => {
    const gateway = await world.gateway({ LOG_LEVEL: "debug" });
    const secretBody = `body-${randomUUID()}`;
    const ticket = await mintTicket(world.redis, tenant.owner);
    const client = await gateway.connect();
    const welcome = await client.hello(ticket);
    await client.subscribe([conversationTopic(tenant.generalId), `conversation:${randomUUID()}`]);
    const sent = await world.say(tenant.owner, tenant.generalId, secretBody);
    const delivered = await client.waitFor((frame) => frame.seq === sent.sequence);
    expect((delivered.d.message as { body: string }).body).toBe(secretBody);

    // Rejected tickets are not logged either: a replay, and a made-up one.
    const badTicket = `bad-${randomUUID()}`;
    for (const rejected of [ticket, badTicket]) {
      const other = await gateway.connect();
      other.send("hello", {
        ticket: rejected,
        protocolVersions: [1],
        clientId: randomUUID(),
        client: "test-client/1.0.0",
      });
      expect((await other.closed).code).toBe(CLOSE_CODES.ticketInvalid);
    }
    client.sendRaw(`{"not":"an envelope","body":"${secretBody}"}`);
    await client.waitFor((frame) => frame.t === "error");
    client.close();
    await client.closed;
    await until(
      () => gateway.process.logs().filter((line) => line.msg === "connection closed").length >= 3,
      5000,
      "the close log lines",
    );

    const output = gateway.process.output();
    expect(output).not.toContain(ticket);
    expect(output).not.toContain(badTicket);
    expect(output).not.toContain(secretBody);
    expect(output).not.toMatch(/cookie/i);

    const mine = gateway.process
      .logs()
      .filter((line) => line.connectionId === welcome.d.connectionId);
    const byMessage = (msg: string) => mine.find((line) => line.msg === msg);
    expect(byMessage("connection opened")).toMatchObject({ userId: tenant.owner.userId });
    expect(byMessage("connection closed")).toMatchObject({
      userId: tenant.owner.userId,
      code: 1000,
    });
    expect(byMessage("security event")).toMatchObject({
      securityEvent: "subscription_denied",
      userId: tenant.owner.userId,
    });
    // Handshake failures have a connection ID and no user.
    const rejected = gateway.process
      .logs()
      .filter((line) => line.securityEvent === "ticket_rejected");
    expect(rejected).toHaveLength(2);
    for (const line of rejected) {
      expect(line.connectionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(line.userId).toBeUndefined();
    }
  });

  it("metrics count connections, subscriptions, delivered events, sweeps and closes by code", async () => {
    const gateway = await world.gateway({ REALTIME_SWEEP_INTERVAL_MS: "500" });
    const client = await world.client(gateway, tenant.owner, [conversationTopic(tenant.generalId)]);
    const sent = await world.say(tenant.owner, tenant.generalId);
    await client.waitFor((frame) => frame.seq === sent.sequence);
    await sleep(1200);
    const during = await gateway.metrics();
    expect(during).toMatchObject({ connections: 1, connectionsOpened: 1, subscriptions: 2 });
    expect(during.eventsDelivered).toBeGreaterThanOrEqual(1);
    expect((during.sweeps as { count: number }).count).toBeGreaterThanOrEqual(1);
    expect(during.rssBytes).toBeGreaterThan(0);

    client.close();
    const unauthenticated = await gateway.connect();
    unauthenticated.send("ping");
    await unauthenticated.closed;
    await until(
      async () => (await gateway.metrics()).connections === 0,
      5000,
      "the connection gauge to return to zero",
    );
    expect(await gateway.metrics()).toMatchObject({
      connections: 0,
      subscriptions: 0,
      handshakeFailures: 1,
      closesByCode: { "1000": 1, "4002": 1 },
    });
    // The private port is not the public one: no metrics or health on /ws's port.
    const publicOrigin = gateway.wsUrl.replace("ws://", "http://").replace(/\/ws$/, "");
    expect((await fetch(`${publicOrigin}/metrics`)).status).toBe(404);
    expect((await fetch(`${publicOrigin}/readyz`)).status).toBe(404);
  });
});
