import { describe, expect, it } from "vitest";
import {
  clientEnvelopeSchema,
  clientEventPayloads,
  CLOSE_CODES,
  controlEventPayloads,
  GATEWAY_ERROR_CODES,
  GATEWAY_LIMITS,
  gatewayEventPayloads,
  isClientEventType,
  parseTopic,
  SUPPORTED_PROTOCOL_VERSIONS,
  TICKET,
  ticketRecordSchema,
  ticketRequestSchema,
  toWire,
} from "../src/index.js";

/** The gateway's side of the realtime protocol (REALTIME_PROTOCOL.md §2–§11). */

const ID = "0193a5b2-7c1e-7a10-9f6b-000000000001";
const OTHER = "0193a5b2-7c1e-7a10-9f6b-0000000000aa";

describe("realtime protocol contracts", () => {
  it("pins the documented limits, close codes and error codes", () => {
    expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual([1]);
    expect(GATEWAY_LIMITS).toMatchObject({
      maxFrameBytes: 16_384,
      maxTopicsPerSubscribe: 200,
      maxSubscriptions: 500,
      maxConnectionsPerUser: 10,
      upgradesPerMinutePerIp: 20,
      helloTimeoutMs: 5000,
      heartbeatIntervalMs: 25_000,
      idleTimeoutMs: 60_000,
      protocolPingIntervalMs: 30_000,
      framesPerWindow: 30,
      frameWindowMs: 10_000,
      strikesToClose: 3,
      strikeWindowMs: 60_000,
      sendBufferBytes: 1_048_576,
      sweepIntervalMs: 60_000,
      drainWaitMs: 10_000,
      reconnectAfterMs: 1500,
    });
    expect(CLOSE_CODES).toEqual({
      normal: 1000,
      goingAway: 1001,
      serverError: 1011,
      protocolError: 4000,
      ticketInvalid: 4001,
      helloTimeout: 4002,
      sessionEnded: 4003,
      heartbeatTimeout: 4004,
      unsupportedVersion: 4005,
      rateLimitAbuse: 4008,
      frameTooLarge: 4009,
      tooManyConnections: 4011,
    });
    expect([...GATEWAY_ERROR_CODES].sort()).toEqual([
      "FORBIDDEN",
      "INTERNAL",
      "INVALID_FRAME",
      "LIMIT_REACHED",
      "NOT_FOUND",
      "NOT_SUBSCRIBED",
      "RATE_LIMITED",
      "UNKNOWN_EVENT",
      "UNSUPPORTED_VERSION",
    ]);
    expect(TICKET).toEqual({ bytes: 32, ttlSeconds: 30, keyPrefix: "rt:ticket:" });
  });

  it("parses the three topic kinds and nothing else", () => {
    expect(parseTopic(`conversation:${ID}`)).toEqual({
      kind: "conversation",
      id: ID,
      topic: `conversation:${ID}`,
    });
    expect(parseTopic(`workspace:${ID}`)?.kind).toBe("workspace");
    expect(parseTopic(`user:${ID}`)?.kind).toBe("user");
    // Compared in lowercase, echoed in that form.
    expect(parseTopic(`CONVERSATION:${ID.toUpperCase()}`)?.topic).toBe(`conversation:${ID}`);
    for (const bad of [
      "",
      ID,
      `document:${ID}`,
      `conversation:${ID}:extra`,
      `conversation:${ID} `,
      "conversation:not-a-uuid",
      `conversation:${ID}\nworkspace:${OTHER}`,
      "rt:control",
      `rt:conv:${ID}`,
      "conversation:*",
    ]) {
      expect(parseTopic(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("the client envelope is strict: v, t, a UUID id and an object payload, nothing more", () => {
    const frame = { v: 1, t: "ping", id: ID, d: {} };
    expect(clientEnvelopeSchema.safeParse(frame).success).toBe(true);
    for (const bad of [
      { ...frame, id: "1" },
      { ...frame, id: undefined },
      { ...frame, d: [] },
      { ...frame, d: null },
      { ...frame, v: "1" },
      { ...frame, t: "" },
      { ...frame, topic: `user:${ID}` },
      { ...frame, seq: 1 },
      [],
      null,
      "ping",
    ]) {
      expect(clientEnvelopeSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("the gateway accepts four client events; typing and presence are unknown until M5", () => {
    expect(Object.keys(clientEventPayloads).sort()).toEqual([
      "hello",
      "ping",
      "subscribe",
      "unsubscribe",
    ]);
    for (const t of ["typing.start", "typing.stop", "presence.set", "message.send", "toString"]) {
      expect(isClientEventType(t), t).toBe(false);
    }
  });

  it("validates each client payload strictly", () => {
    const hello = { ticket: "FAKE-TICKET-VALUE", protocolVersions: [1], clientId: OTHER };
    expect(clientEventPayloads.hello.safeParse(hello).success).toBe(true);
    expect(clientEventPayloads.hello.safeParse({ ...hello, client: "web/1.0.0" }).success).toBe(
      true,
    );
    for (const bad of [
      { ...hello, ticket: "" },
      { ...hello, ticket: "x".repeat(129) },
      { ...hello, protocolVersions: [] },
      { ...hello, clientId: "tab-1" },
      { ...hello, userId: ID },
    ]) {
      expect(clientEventPayloads.hello.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }

    const topic = `conversation:${ID}`;
    expect(clientEventPayloads.subscribe.safeParse({ topics: [topic] }).success).toBe(true);
    expect(
      clientEventPayloads.subscribe.safeParse({ topics: Array.from({ length: 200 }, () => topic) })
        .success,
    ).toBe(true);
    for (const bad of [
      { topics: [] },
      { topics: Array.from({ length: 201 }, () => topic) },
      { topics: ["nonsense"] },
      { topics: [topic], userId: ID },
      { topics: topic },
    ]) {
      expect(clientEventPayloads.subscribe.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    // Unknown names are ignored by unsubscribe, so only shape and size are checked.
    expect(clientEventPayloads.unsubscribe.safeParse({ topics: ["nonsense"] }).success).toBe(true);
    expect(clientEventPayloads.unsubscribe.safeParse({ topics: [] }).success).toBe(false);
    expect(clientEventPayloads.ping.safeParse({}).success).toBe(true);
    expect(clientEventPayloads.ping.safeParse({ at: 1 }).success).toBe(false);
  });

  it("the ticket request names the gateway audience only, and the record never holds the ticket", () => {
    expect(ticketRequestSchema.safeParse({ audience: "gateway" }).success).toBe(true);
    for (const bad of [
      { audience: "collab", documentId: ID },
      { audience: "gateway", userId: ID },
      { audience: "gateway", sessionId: ID },
      {},
    ]) {
      expect(ticketRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const record = {
      userId: ID,
      sessionId: OTHER,
      audience: "gateway",
      issuedAt: "2026-12-11T10:00:00.000Z",
    };
    expect(ticketRecordSchema.safeParse(record).success).toBe(true);
    expect(ticketRecordSchema.safeParse({ ...record, ticket: "FAKE-TICKET-VALUE" }).success).toBe(
      false,
    );
  });

  it("validates what the gateway itself sends", () => {
    expect(
      gatewayEventPayloads["conversation.head"].safeParse({ conversationId: ID, lastSequence: 418 })
        .success,
    ).toBe(true);
    expect(
      gatewayEventPayloads["conversation.head"].safeParse({ conversationId: ID, lastSequence: 0 })
        .success,
    ).toBe(false);
    expect(
      gatewayEventPayloads.ack.safeParse({
        results: [
          { topic: `conversation:${ID}`, ok: true, lastSequence: 0 },
          { topic: `workspace:${ID}`, ok: true },
          { topic: `conversation:${OTHER}`, ok: false, code: "NOT_FOUND" },
        ],
      }).success,
    ).toBe(true);
    // A refusal can only ever be NOT_FOUND.
    expect(
      gatewayEventPayloads.ack.safeParse({
        results: [{ topic: `conversation:${OTHER}`, ok: false, code: "FORBIDDEN" }],
      }).success,
    ).toBe(false);
    expect(gatewayEventPayloads["session.expired"].safeParse({ reason: "revoked" }).success).toBe(
      true,
    );
    expect(gatewayEventPayloads["session.expired"].safeParse({ reason: "other" }).success).toBe(
      false,
    );
    expect(
      gatewayEventPayloads["subscription.revoked"].safeParse({
        topic: `conversation:${ID}`,
        reason: "membership_removed",
      }).success,
    ).toBe(true);
  });

  it("session.revoked is a control event with a reason, published on rt:control without a topic", () => {
    expect(
      controlEventPayloads["session.revoked"].safeParse({ sessionId: ID, reason: "revoked" })
        .success,
    ).toBe(true);
    expect(controlEventPayloads["session.revoked"].safeParse({ sessionId: ID }).success).toBe(
      false,
    );
    const wire = toWire(
      {
        scope: "control",
        t: "session.revoked",
        d: { sessionId: ID, reason: "password_changed" },
      },
      new Date("2026-12-11T10:00:00.000Z"),
    );
    expect(wire).toEqual({
      channel: "rt:control",
      envelope: {
        v: 1,
        t: "session.revoked",
        ts: "2026-12-11T10:00:00.000Z",
        d: { sessionId: ID, reason: "password_changed" },
      },
    });
  });
});
