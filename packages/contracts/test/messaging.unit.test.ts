import { describe, expect, it } from "vitest";
import {
  createChannelRequestSchema,
  createDmRequestSchema,
  createInvitationRequestSchema,
  editMessageRequestSchema,
  messageHistoryQuerySchema,
  type OutboundEvent,
  sendMessageRequestSchema,
  serverEventEnvelopeSchema,
  syncQuerySchema,
  toWire,
  updateChannelRequestSchema,
} from "../src/index.js";

const ID = "0193a5b2-7c1e-7a10-9f6b-000000000001";
const OTHER = "0193a5b2-7c1e-7a10-9f6b-000000000002";

describe("messaging contracts (API §4.5, §4.6)", () => {
  it("validates message bodies by length only, after trimming", () => {
    expect(sendMessageRequestSchema.parse({ clientMessageId: ID, body: "  hi  " }).body).toBe("hi");
    expect(sendMessageRequestSchema.safeParse({ clientMessageId: ID, body: "   " }).success).toBe(
      false,
    );
    expect(
      sendMessageRequestSchema.safeParse({ clientMessageId: ID, body: "x".repeat(4000) }).success,
    ).toBe(true);
    expect(
      sendMessageRequestSchema.safeParse({ clientMessageId: ID, body: "x".repeat(4001) }).success,
    ).toBe(false);
    // Markup is plain text to the server.
    expect(
      editMessageRequestSchema.parse({ body: "<script>alert(1)</script> **bold**" }).body,
    ).toBe("<script>alert(1)</script> **bold**");
    expect(sendMessageRequestSchema.safeParse({ clientMessageId: "nope", body: "x" }).success).toBe(
      false,
    );
  });

  it("validates channel names and the one-way visibility change", () => {
    expect(
      createChannelRequestSchema.safeParse({ name: "design-team", visibility: "public" }).success,
    ).toBe(true);
    for (const name of ["Design", "-lead", "has space", "x".repeat(81), ""]) {
      expect(
        createChannelRequestSchema.safeParse({ name, visibility: "public" }).success,
        name,
      ).toBe(false);
    }
    expect(updateChannelRequestSchema.safeParse({ visibility: "private" }).success).toBe(true);
    expect(updateChannelRequestSchema.safeParse({ visibility: "public" }).success).toBe(false);
    expect(updateChannelRequestSchema.safeParse({}).success).toBe(false);
    expect(updateChannelRequestSchema.safeParse({ topic: null }).success).toBe(true);
  });

  it("takes 1 to 8 distinct other participants for a DM", () => {
    expect(createDmRequestSchema.safeParse({ userIds: [] }).success).toBe(false);
    expect(createDmRequestSchema.safeParse({ userIds: [ID, ID] }).success).toBe(false);
    const nine = Array.from(
      { length: 9 },
      (_, i) => `0193a5b2-7c1e-7a10-9f6b-${String(i).padStart(12, "0")}`,
    );
    expect(createDmRequestSchema.safeParse({ userIds: nine.slice(0, 8) }).success).toBe(true);
    expect(createDmRequestSchema.safeParse({ userIds: nine }).success).toBe(false);
  });

  it("pages history by before or after, never both, and sync by after", () => {
    expect(messageHistoryQuerySchema.parse({ before: "10" })).toEqual({ before: 10, limit: 50 });
    expect(messageHistoryQuerySchema.safeParse({ before: "10", after: "2" }).success).toBe(false);
    expect(syncQuerySchema.parse({ after: "0" })).toEqual({ after: 0, limit: 200 });
    expect(syncQuerySchema.safeParse({}).success).toBe(false);
    expect(syncQuerySchema.safeParse({ after: "-1" }).success).toBe(false);
  });
});

describe("guest invitations (API §4.4, FR-014)", () => {
  it("requires channels for guests and refuses them for members", () => {
    expect(
      createInvitationRequestSchema.safeParse({ role: "guest", channelIds: [ID] }).success,
    ).toBe(true);
    const noChannels = createInvitationRequestSchema.safeParse({ role: "guest" });
    expect(noChannels.success).toBe(false);
    expect(noChannels.error?.issues[0]?.path).toEqual(["channelIds"]);
    expect(createInvitationRequestSchema.safeParse({ role: "guest", channelIds: [] }).success).toBe(
      false,
    );
    expect(createInvitationRequestSchema.safeParse({ role: "member" }).success).toBe(true);
    expect(
      createInvitationRequestSchema.safeParse({ role: "member", channelIds: [ID] }).success,
    ).toBe(false);
    expect(
      createInvitationRequestSchema.safeParse({ role: "guest", channelIds: [ID, ID] }).success,
    ).toBe(false);
    expect(createInvitationRequestSchema.safeParse({ role: "admin" }).success).toBe(false);
  });
});

describe("realtime envelope (REALTIME_PROTOCOL §4)", () => {
  const message = {
    id: ID,
    conversationId: OTHER,
    sequence: 4,
    updatedSequence: 6,
    authorId: ID,
    clientMessageId: OTHER,
    body: "hello",
    mentions: [],
    createdAt: "2026-12-01T10:00:00.000Z",
    editedAt: "2026-12-01T10:01:00.000Z",
    deletedAt: null,
  };

  it("routes each scope to its Redis channel and topic, with seq on message events", () => {
    const now = new Date("2026-12-01T10:02:00.000Z");
    const conversation = toWire(
      {
        scope: "conversation",
        workspaceId: ID,
        conversationId: OTHER,
        t: "message.updated",
        d: { message },
        seq: 6,
      },
      now,
    );
    expect(conversation.channel).toBe(`rt:conv:${OTHER}`);
    expect(conversation.envelope).toEqual({
      v: 1,
      t: "message.updated",
      ts: "2026-12-01T10:02:00.000Z",
      topic: `conversation:${OTHER}`,
      seq: 6,
      d: { message },
    });
    expect(serverEventEnvelopeSchema.safeParse(conversation.envelope).success).toBe(true);
    expect(
      toWire({
        scope: "workspace",
        workspaceId: ID,
        t: "member.removed",
        d: { workspaceId: ID, userId: OTHER },
      }).channel,
    ).toBe(`rt:ws:${ID}`);
    expect(
      toWire({ scope: "user", userId: ID, t: "conversation.left", d: { conversationId: OTHER } })
        .envelope.topic,
    ).toBe(`user:${ID}`);
    const control = toWire({
      scope: "control",
      t: "workspace.revoked_all",
      d: { workspaceId: ID },
    });
    expect(control.channel).toBe("rt:control");
    expect(control.envelope).not.toHaveProperty("topic");
  });

  it("strips fields a topic may not carry and refuses malformed payloads", () => {
    const joined = toWire({
      scope: "workspace",
      workspaceId: ID,
      t: "member.joined",
      d: {
        workspaceId: ID,
        member: {
          user: { id: OTHER, name: "Sam", image: null, email: "sam@example.test" },
          role: "member",
          joinedAt: "2026-12-01T10:00:00.000Z",
        },
      } as OutboundEvent["d"],
    } as OutboundEvent);
    expect(JSON.stringify(joined.envelope)).not.toContain("example.test");
    expect(() =>
      toWire({
        scope: "conversation",
        workspaceId: ID,
        conversationId: OTHER,
        t: "message.created",
        d: { message: { ...message, sequence: -1 } },
        seq: 1,
      }),
    ).toThrow();
  });
});
