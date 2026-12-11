import { z } from "zod";
import { userSchema, workspaceRoleSchema, workspaceSchema } from "../../identity.js";
import { conversationSchema, conversationSummarySchema, messageSchema } from "../../messaging.js";
import { workspaceMemberSchema } from "../../tenancy.js";

/**
 * Realtime protocol v1 (REALTIME_PROTOCOL.md): the server → client events
 * that `web` publishes to Redis after a commit (§4, §6.2–§6.4) and the
 * control events of §9. The gateway (M3b) relays topic events unchanged.
 */

export const PROTOCOL_VERSION = 1;

/** Redis pub/sub channels (ADR 0011). */
export const REDIS_CHANNELS = {
  conversation: (conversationId: string) => `rt:conv:${conversationId}`,
  workspace: (workspaceId: string) => `rt:ws:${workspaceId}`,
  user: (userId: string) => `rt:user:${userId}`,
  control: "rt:control",
} as const;

/** Topic names as clients see them (§1). */
export const TOPICS = {
  conversation: (conversationId: string) => `conversation:${conversationId}`,
  workspace: (workspaceId: string) => `workspace:${workspaceId}`,
  user: (userId: string) => `user:${userId}`,
} as const;

const id = z.uuid();
/** A member as broadcast: no email, and no `actions` (those are per viewer). */
const broadcastMember = workspaceMemberSchema.omit({ actions: true }).extend({ user: userSchema });

/** §6.2 conversation topic. Durable message events carry `seq`. */
export const conversationEventPayloads = {
  "message.created": z.object({ message: messageSchema }),
  "message.updated": z.object({ message: messageSchema }),
  "message.deleted": z.object({ message: messageSchema }),
  "conversation.updated": z.object({ conversation: conversationSchema }),
  "conversation.member_added": z.object({ conversationId: id, user: userSchema }),
  "conversation.member_removed": z.object({ conversationId: id, userId: id }),
  "conversation.deleted": z.object({ conversationId: id }),
} as const;

/** §6.3 workspace topic (presence events arrive with the gateway). */
export const workspaceEventPayloads = {
  "member.joined": z.object({ workspaceId: id, member: broadcastMember }),
  "member.updated": z.object({ workspaceId: id, userId: id, role: workspaceRoleSchema }),
  "member.removed": z.object({ workspaceId: id, userId: id }),
  "channel.created": z.object({ conversation: conversationSchema }),
  "channel.updated": z.object({ conversation: conversationSchema }),
  "channel.removed": z.object({ conversationId: id }),
  "workspace.updated": z.object({ workspace: workspaceSchema.omit({ role: true }) }),
} as const;

/** §6.4 user topic (notification events arrive in M5). */
export const userEventPayloads = {
  "conversation.joined": z.object({ summary: conversationSummarySchema }),
  "conversation.left": z.object({ conversationId: id }),
  "read.updated": z.object({
    conversationId: id,
    lastReadSequence: z.number().int().min(0),
    unreadCount: z.number().int().min(0),
    mentionCount: z.number().int().min(0),
  }),
  "workspace.joined": z.object({ workspace: workspaceSchema }),
  "workspace.access_revoked": z.object({
    workspaceId: id,
    reason: z.enum(["removed", "left", "workspace_deleted", "organization_deleted"]),
  }),
  "workspace.role_changed": z.object({ workspaceId: id, role: workspaceRoleSchema }),
} as const;

/** §9 control events on `rt:control`, applied by every realtime instance. */
export const controlEventPayloads = {
  "session.revoked": z.object({
    sessionId: id,
    /** Told to the client in `session.expired` before close `4003`. */
    reason: z.enum(["revoked", "password_changed"]),
  }),
  "workspace.access_revoked": z.object({ workspaceId: id, userId: id }),
  "workspace.revoked_all": z.object({ workspaceId: id }),
  "workspace.role_changed": z.object({ workspaceId: id, userId: id }),
  "conversation.access_revoked": z.object({ conversationId: id, userId: id }),
  "conversation.revoked_all": z.object({ conversationId: id }),
} as const;

export type ConversationEventType = keyof typeof conversationEventPayloads;
export type WorkspaceEventType = keyof typeof workspaceEventPayloads;
export type UserEventType = keyof typeof userEventPayloads;
export type ControlEventType = keyof typeof controlEventPayloads;

/** The durable conversation events: each carries `seq` (§4). */
export const SEQUENCED_EVENTS = ["message.created", "message.updated", "message.deleted"] as const;

/** The server → client envelope (§4). */
export const serverEventEnvelopeSchema = z.strictObject({
  v: z.literal(PROTOCOL_VERSION),
  t: z.string().min(1),
  ts: z.iso.datetime(),
  /** On `ack`, `error` and `pong`: the client frame this answers. */
  re: z.uuid().optional(),
  topic: z.string().optional(),
  seq: z.number().int().min(1).optional(),
  d: z.record(z.string(), z.unknown()),
});

export type ServerEventEnvelope = z.infer<typeof serverEventEnvelopeSchema>;

/** One event `web` publishes after a commit: where it goes and what it says. */
export type OutboundEvent =
  | {
      scope: "conversation";
      conversationId: string;
      /** For the republish job: whose conversation this is. */
      workspaceId: string;
      t: ConversationEventType;
      seq?: number;
      d: Record<string, unknown>;
    }
  | { scope: "workspace"; workspaceId: string; t: WorkspaceEventType; d: Record<string, unknown> }
  | { scope: "user"; userId: string; t: UserEventType; d: Record<string, unknown> }
  | { scope: "control"; t: ControlEventType; d: Record<string, unknown> };

/** The payload schema for an outbound event; publishing validates with it. */
export function payloadSchemaOf(event: OutboundEvent): z.ZodType {
  switch (event.scope) {
    case "conversation":
      return conversationEventPayloads[event.t];
    case "workspace":
      return workspaceEventPayloads[event.t];
    case "user":
      return userEventPayloads[event.t];
    case "control":
      return controlEventPayloads[event.t];
  }
}

/** The Redis channel and the envelope for an outbound event. */
export function toWire(
  event: OutboundEvent,
  now: Date = new Date(),
): { channel: string; envelope: ServerEventEnvelope } {
  const d = payloadSchemaOf(event).parse(event.d) as Record<string, unknown>;
  const base = { v: PROTOCOL_VERSION, t: event.t, ts: now.toISOString(), d } as const;
  switch (event.scope) {
    case "conversation":
      return {
        channel: REDIS_CHANNELS.conversation(event.conversationId),
        envelope: {
          ...base,
          topic: TOPICS.conversation(event.conversationId),
          ...(event.seq === undefined ? {} : { seq: event.seq }),
        },
      };
    case "workspace":
      return {
        channel: REDIS_CHANNELS.workspace(event.workspaceId),
        envelope: { ...base, topic: TOPICS.workspace(event.workspaceId) },
      };
    case "user":
      return {
        channel: REDIS_CHANNELS.user(event.userId),
        envelope: { ...base, topic: TOPICS.user(event.userId) },
      };
    case "control":
      return { channel: REDIS_CHANNELS.control, envelope: base };
  }
}
