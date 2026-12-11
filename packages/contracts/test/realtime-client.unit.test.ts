import { describe, expect, it } from "vitest";
import { parseServerEvent, toWire } from "../src/index.js";

/** How a client reads server frames (REALTIME_PROTOCOL.md §4, §15). */

const ID = "0193a5b2-7c1e-7a10-9f6b-000000000001";
const OTHER = "0193a5b2-7c1e-7a10-9f6b-0000000000aa";
const NOW = "2026-12-11T10:00:00.000Z";

const message = {
  id: ID,
  conversationId: OTHER,
  sequence: 4,
  updatedSequence: 4,
  authorId: ID,
  clientMessageId: OTHER,
  body: "hello",
  mentions: [],
  createdAt: NOW,
  editedAt: null,
  deletedAt: null,
};

describe("parseServerEvent", () => {
  it("reads what web publishes: the envelope of toWire parses to a typed event", () => {
    const { envelope } = toWire(
      {
        scope: "conversation",
        workspaceId: ID,
        conversationId: OTHER,
        t: "message.created",
        seq: 4,
        d: { message },
      },
      new Date(NOW),
    );
    const event = parseServerEvent(JSON.parse(JSON.stringify(envelope)));
    expect(event).toEqual({
      t: "message.created",
      ts: NOW,
      topic: `conversation:${OTHER}`,
      seq: 4,
      d: { message },
    });
  });

  it("reads the gateway's own frames", () => {
    expect(
      parseServerEvent({
        v: 1,
        t: "welcome",
        ts: NOW,
        d: {
          protocolVersion: 1,
          connectionId: ID,
          userId: OTHER,
          heartbeatIntervalMs: 25_000,
          idleTimeoutMs: 60_000,
          sessionExpiresAt: NOW,
          limits: { maxFrameBytes: 16_384, maxSubscriptions: 500 },
        },
      }),
    ).toMatchObject({ t: "welcome", d: { userId: OTHER, heartbeatIntervalMs: 25_000 } });
    expect(
      parseServerEvent({
        v: 1,
        t: "ack",
        ts: NOW,
        re: ID,
        d: {
          results: [
            { topic: `conversation:${ID}`, ok: true, lastSequence: 9 },
            { topic: `conversation:${OTHER}`, ok: false, code: "NOT_FOUND" },
          ],
        },
      }),
    ).toMatchObject({ t: "ack", re: ID, d: { results: [{ ok: true }, { ok: false }] } });
    expect(
      parseServerEvent({
        v: 1,
        t: "conversation.head",
        ts: NOW,
        topic: `conversation:${ID}`,
        d: { conversationId: ID, lastSequence: 12 },
      }),
    ).toMatchObject({ t: "conversation.head", d: { lastSequence: 12 } });
    expect(parseServerEvent({ v: 1, t: "pong", ts: NOW, re: ID, d: {} })).toMatchObject({
      t: "pong",
      re: ID,
    });
  });

  it("ignores unknown properties at every level (§4, §15: compatible additions)", () => {
    const event = parseServerEvent({
      v: 1,
      t: "welcome",
      ts: NOW,
      traceId: "added-later",
      d: {
        protocolVersion: 1,
        connectionId: ID,
        userId: OTHER,
        heartbeatIntervalMs: 25_000,
        idleTimeoutMs: 60_000,
        sessionExpiresAt: NOW,
        limits: { maxFrameBytes: 16_384, maxSubscriptions: 500, maxTopics: 200 },
        region: "added-later",
      },
    });
    expect(event?.t).toBe("welcome");
    expect(JSON.stringify(event)).not.toContain("added-later");
    // A new error code and a new revocation reason are compatible changes too.
    expect(
      parseServerEvent({
        v: 1,
        t: "error",
        ts: NOW,
        d: { code: "SOMETHING_NEW", message: "x", retryable: false },
      })?.t,
    ).toBe("error");
    expect(
      parseServerEvent({
        v: 1,
        t: "subscription.revoked",
        ts: NOW,
        d: { topic: `conversation:${ID}`, reason: "a_new_reason" },
      })?.t,
    ).toBe("subscription.revoked");
  });

  it("returns null for anything it does not understand", () => {
    const head = { conversationId: ID, lastSequence: 3 };
    for (const frame of [
      null,
      "text",
      42,
      [],
      {},
      { v: 2, t: "pong", ts: NOW, d: {} }, // another protocol version
      { v: 1, t: "reaction.added", ts: NOW, d: {} }, // an event from the future
      { v: 1, t: "conversation.head", ts: NOW, d: { ...head, lastSequence: "3" } },
      { v: 1, t: "conversation.head", ts: NOW, d: { ...head, conversationId: "not-a-uuid" } },
      { v: 1, t: "message.created", ts: NOW, seq: 4, d: { message: { ...message, id: 7 } } },
      { v: 1, t: "message.created", ts: NOW, seq: 0, d: { message } },
      // A durable message event without its sequence cannot be ordered.
      { v: 1, t: "message.created", ts: NOW, d: { message } },
      { v: 1, t: "pong", ts: NOW }, // no payload
      { v: 1, t: "__proto__", ts: NOW, d: {} },
      { v: 1, t: "constructor", ts: NOW, d: {} },
    ]) {
      expect(parseServerEvent(frame), JSON.stringify(frame)).toBeNull();
    }
  });
});
