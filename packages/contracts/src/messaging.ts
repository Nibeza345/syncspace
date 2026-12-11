import { z } from "zod";
import { dataEnvelope, pageEnvelope, paginationQuerySchema } from "./envelope.js";
import { userSchema } from "./identity.js";

/**
 * Messaging contracts (API.md §2, §4.5, §4.6): conversations, members,
 * messages, read state. Permission names are the vocabulary of
 * PERMISSIONS.md §4.2; `@syncspace/authz` implements them.
 */

/** PERMISSIONS.md §4.2, decided against one conversation. */
export const CONVERSATION_PERMISSIONS = [
  "conversation.read",
  "channel.join",
  "channel.leave",
  "channel.update",
  "channel.archive",
  "channel.delete",
  "channel.member.add",
  "channel.member.remove",
  "message.send",
  "message.edit",
  "message.delete.own",
  "message.delete.any",
  "conversation.mark_read",
  "realtime.subscribe.conversation",
] as const;

export type ConversationPermission = (typeof CONVERSATION_PERMISSIONS)[number];

/** Product limits of API.md §5 that messaging enforces. */
export const MESSAGING_LIMITS = {
  channelsPerWorkspace: 500,
  membershipsPerUserPerWorkspace: 500,
  messageBodyMax: 4000,
  channelNameMax: 80,
  topicMax: 250,
  groupDmOthersMax: 8,
  membersPerAddRequest: 50,
  membersOnCreate: 50,
  invitationChannelsMax: 50,
  historyPageDefault: 50,
  historyPageMax: 100,
  syncPageDefault: 200,
  syncPageMax: 200,
  /** A sync further behind than this answers 409 SYNC_RESET_REQUIRED. */
  syncResetAfter: 2000,
} as const;

export const CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** The default channel every workspace has (API §4.2). */
export const DEFAULT_CHANNEL_NAME = "general";

export const channelNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a channel name.")
  .max(MESSAGING_LIMITS.channelNameMax, "Use at most 80 characters.")
  .regex(
    CHANNEL_NAME_PATTERN,
    "Use lowercase letters, digits and hyphens, starting with a letter or digit.",
  );

export const topicSchema = z
  .string()
  .trim()
  .max(MESSAGING_LIMITS.topicMax, "Use at most 250 characters.");

/** Plain text, stored as sent after trimming; the Markdown subset is rendered by clients. */
export const messageBodySchema = z
  .string()
  .trim()
  .min(1, "Write a message.")
  .max(MESSAGING_LIMITS.messageBodyMax, "Use at most 4,000 characters.");

/** A JSON number that is a valid sequence (safe integer, not negative). */
const sequenceSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const sequenceQuery = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const uniqueIds = (min: number, max: number) =>
  z
    .array(z.uuid())
    .min(min)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, { message: "List each person once." });

export const conversationKindSchema = z.enum(["channel", "dm", "group_dm"]);
export const conversationVisibilitySchema = z.enum(["public", "private"]);

// ---- requests ---------------------------------------------------------------

export const createChannelRequestSchema = z.strictObject({
  name: channelNameSchema,
  visibility: conversationVisibilitySchema,
  topic: topicSchema.optional(),
  memberIds: uniqueIds(0, MESSAGING_LIMITS.membersOnCreate).optional(),
});

export const createDmRequestSchema = z.strictObject({
  /** The other participants: 1 makes a `dm`, 2–8 a `group_dm`. */
  userIds: uniqueIds(1, MESSAGING_LIMITS.groupDmOthersMax),
});

export const updateChannelRequestSchema = z
  .strictObject({
    name: channelNameSchema.optional(),
    topic: topicSchema.nullable().optional(),
    /** A channel can become private, never public again. */
    visibility: z.literal("private", { error: "A channel can only be made private." }).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "Change at least one setting." });

export const addConversationMembersRequestSchema = z.strictObject({
  userIds: uniqueIds(1, MESSAGING_LIMITS.membersPerAddRequest),
});

export const sendMessageRequestSchema = z.strictObject({
  clientMessageId: z.uuid(),
  body: messageBodySchema,
});

export const editMessageRequestSchema = z.strictObject({ body: messageBodySchema });

export const markReadRequestSchema = z.strictObject({ sequence: sequenceSchema });

export const channelsQuerySchema = paginationQuerySchema.extend({
  query: z.string().trim().min(1).max(MESSAGING_LIMITS.channelNameMax).optional(),
});

export const conversationMembersQuerySchema = paginationQuerySchema;

export const messageHistoryQuerySchema = z
  .strictObject({
    before: sequenceQuery.min(1).optional(),
    after: sequenceQuery.optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MESSAGING_LIMITS.historyPageMax)
      .default(MESSAGING_LIMITS.historyPageDefault),
  })
  .refine((value) => value.before === undefined || value.after === undefined, {
    message: "Use either before or after.",
    path: ["after"],
  });

export const syncQuerySchema = z.strictObject({
  after: sequenceQuery,
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MESSAGING_LIMITS.syncPageMax)
    .default(MESSAGING_LIMITS.syncPageDefault),
});

// ---- resources --------------------------------------------------------------

export const conversationSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  kind: conversationKindSchema,
  visibility: conversationVisibilitySchema,
  name: z.string().nullable(),
  topic: z.string().nullable(),
  isDefault: z.boolean(),
  /** `dm` and `group_dm`: the current participants. `null` for channels. */
  participantIds: z.array(z.uuid()).nullable(),
  lastSequence: sequenceSchema,
  lastMessageSequence: sequenceSchema,
  lastMessageAt: z.iso.datetime().nullable(),
  createdBy: z.uuid(),
  createdAt: z.iso.datetime(),
  archivedAt: z.iso.datetime().nullable(),
});

/** Conversation and the caller's read state (sidebar). Counts are exact. */
export const conversationSummarySchema = z.object({
  conversation: conversationSchema,
  lastReadSequence: sequenceSchema,
  unreadCount: z.number().int().min(0),
  mentionCount: z.number().int().min(0),
});

export const messageSchema = z.object({
  id: z.uuid(),
  conversationId: z.uuid(),
  sequence: sequenceSchema,
  updatedSequence: sequenceSchema,
  authorId: z.uuid(),
  clientMessageId: z.uuid(),
  /** "" for a deleted message. */
  body: z.string(),
  mentions: z.array(z.uuid()),
  createdAt: z.iso.datetime(),
  editedAt: z.iso.datetime().nullable(),
  deletedAt: z.iso.datetime().nullable(),
});

export const readStateSchema = z.object({
  lastReadSequence: sequenceSchema,
  unreadCount: z.number().int().min(0),
  mentionCount: z.number().int().min(0),
});

export const publicChannelSchema = z.object({
  conversation: conversationSchema,
  isMember: z.boolean(),
  memberCount: z.number().int().min(0),
});

export const conversationMemberSchema = z.object({
  user: userSchema,
  joinedAt: z.iso.datetime(),
});

// ---- responses --------------------------------------------------------------

export const conversationsResponseSchema = dataEnvelope(z.array(conversationSummarySchema));
export const channelsResponseSchema = pageEnvelope(publicChannelSchema);
export const conversationResponseSchema = dataEnvelope(conversationSchema);
export const conversationDetailResponseSchema = dataEnvelope(
  z.object({
    conversation: conversationSchema,
    isMember: z.boolean(),
    /** `null` when the caller previews a public channel without being a member. */
    lastReadSequence: sequenceSchema.nullable(),
    memberCount: z.number().int().min(0),
    /**
     * What the caller may do in this conversation, decided by the policy.
     * A hint for the interface: every request is decided again.
     */
    permissions: z.array(z.enum(CONVERSATION_PERMISSIONS)),
  }),
);
export const conversationSummaryResponseSchema = dataEnvelope(conversationSummarySchema);
export const conversationMembersResponseSchema = pageEnvelope(conversationMemberSchema);
export const addConversationMembersResponseSchema = dataEnvelope(
  z.object({ added: z.array(z.uuid()) }),
);
export const messageResponseSchema = dataEnvelope(messageSchema);
export const messagesResponseSchema = z.strictObject({
  data: z.array(messageSchema),
  page: z.strictObject({ hasMore: z.boolean() }),
  lastSequence: sequenceSchema,
});
export const syncResponseSchema = z.strictObject({
  data: z.array(messageSchema),
  lastSequence: sequenceSchema,
  hasMore: z.boolean(),
});
export const readStateResponseSchema = dataEnvelope(readStateSchema);

export type ConversationKind = z.infer<typeof conversationKindSchema>;
export type ConversationVisibility = z.infer<typeof conversationVisibilitySchema>;
export type Conversation = z.infer<typeof conversationSchema>;
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;
export type Message = z.infer<typeof messageSchema>;
export type ReadState = z.infer<typeof readStateSchema>;
export type PublicChannel = z.infer<typeof publicChannelSchema>;
export type ConversationMember = z.infer<typeof conversationMemberSchema>;
export type ConversationDetail = z.infer<typeof conversationDetailResponseSchema>["data"];
export type CreateChannelRequest = z.infer<typeof createChannelRequestSchema>;
export type UpdateChannelRequest = z.infer<typeof updateChannelRequestSchema>;
