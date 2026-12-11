/**
 * Messaging tables (docs/database/SCHEMA.md §4.10–§4.14): conversations,
 * their members, messages and mentions, and the guest-invitation channel
 * grants that reference conversations.
 *
 * Partial indexes and the `INCLUDE` columns of
 * `messages_conversation_sequence_key` are hand-edited into the generated
 * migration (`0004_messaging`, SCHEMA §7); `messaging-schema.int.test.ts`
 * asserts every constraint and index.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./identity.js";
import { invitations, workspaceMembers, workspaces } from "./tenancy.js";

export const conversationKind = pgEnum("conversation_kind", ["channel", "dm", "group_dm"]);
export const conversationVisibility = pgEnum("conversation_visibility", ["public", "private"]);

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
/** Sequences are JSON numbers in the API (safe up to 2^53), so `mode: "number"`. */
const sequence = (name: string) => bigint(name, { mode: "number" });

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuidv7()`),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: conversationKind("kind").notNull(),
    visibility: conversationVisibility("visibility").notNull(),
    name: text("name"),
    topic: text("topic"),
    isDefault: boolean("is_default").notNull().default(false),
    dmKey: text("dm_key"),
    lastSequence: sequence("last_sequence").notNull().default(0),
    lastMessageSequence: sequence("last_message_sequence").notNull().default(0),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    unique("conversations_workspace_id_id_key").on(t.workspaceId, t.id),
    // Channel names are lowercase by format, so lower(name) only guards the rule.
    uniqueIndex("conversations_channel_name_key")
      .on(t.workspaceId, sql`lower(${t.name})`)
      .where(sql`${t.kind} = 'channel' AND ${t.deletedAt} IS NULL`),
    uniqueIndex("conversations_dm_key")
      .on(t.workspaceId, t.dmKey)
      .where(sql`${t.dmKey} IS NOT NULL`),
    uniqueIndex("conversations_default_key")
      .on(t.workspaceId)
      .where(sql`${t.isDefault}`),
    index("conversations_public_idx")
      .on(t.workspaceId, t.name)
      .where(sql`${t.kind} = 'channel' AND ${t.visibility} = 'public' AND ${t.deletedAt} IS NULL`),
    index("conversations_deleted_at_idx")
      .on(t.deletedAt)
      .where(sql`${t.deletedAt} IS NOT NULL`),
    check("conversations_visibility", sql`${t.kind} = 'channel' OR ${t.visibility} = 'private'`),
    check("conversations_name_kind", sql`(${t.kind} = 'channel') = (${t.name} IS NOT NULL)`),
    check(
      "conversations_name_format",
      sql`${t.name} IS NULL OR (char_length(${t.name}) BETWEEN 1 AND 80 AND ${t.name} ~ '^[a-z0-9][a-z0-9-]*$')`,
    ),
    check("conversations_topic_length", sql`${t.topic} IS NULL OR char_length(${t.topic}) <= 250`),
    check("conversations_dm_key_kind", sql`(${t.kind} = 'channel') = (${t.dmKey} IS NULL)`),
    check("conversations_dm_key_format", sql`${t.dmKey} IS NULL OR ${t.dmKey} ~ '^[0-9a-f]{64}$'`),
    check(
      "conversations_default_public_channel",
      sql`NOT ${t.isDefault} OR (${t.kind} = 'channel' AND ${t.visibility} = 'public')`,
    ),
    check(
      "conversations_sequences",
      sql`${t.lastMessageSequence} >= 0 AND ${t.lastMessageSequence} <= ${t.lastSequence}`,
    ),
  ],
);

export const conversationMembers = pgTable(
  "conversation_members",
  {
    conversationId: uuid("conversation_id").notNull(),
    userId: uuid("user_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    lastReadSequence: sequence("last_read_sequence").notNull().default(0),
    lastReadAt: timestamp("last_read_at", { withTimezone: true }),
    addedBy: uuid("added_by").references(() => users.id, { onDelete: "set null" }),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "conversation_members_pkey", columns: [t.conversationId, t.userId] }),
    foreignKey({
      name: "conversation_members_conversation_fk",
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "conversation_members_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId],
    }).onDelete("cascade"),
    index("conversation_members_user_idx").on(t.workspaceId, t.userId),
    check("conversation_members_last_read", sql`${t.lastReadSequence} >= 0`),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuidv7()`),
    workspaceId: uuid("workspace_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    sequence: sequence("sequence").notNull(),
    updatedSequence: sequence("updated_sequence").notNull(),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    clientMessageId: uuid("client_message_id").notNull(),
    body: text("body").notNull(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: uuid("deleted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "messages_conversation_fk",
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
    unique("messages_workspace_id_key").on(t.workspaceId, t.id),
    // INCLUDE (author_id, deleted_at) is added in the migration: index-only unread counts.
    uniqueIndex("messages_conversation_sequence_key").on(t.conversationId, t.sequence),
    uniqueIndex("messages_idempotency_key").on(t.conversationId, t.authorId, t.clientMessageId),
    index("messages_conversation_updated_idx").on(t.conversationId, t.updatedSequence),
    check("messages_sequence_positive", sql`${t.sequence} > 0`),
    check("messages_updated_sequence", sql`${t.updatedSequence} >= ${t.sequence}`),
    check("messages_body_length", sql`char_length(${t.body}) <= 4000`),
    check("messages_tombstone_body", sql`${t.deletedAt} IS NULL OR ${t.body} = ''`),
  ],
);

export const messageMentions = pgTable(
  "message_mentions",
  {
    messageId: uuid("message_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "message_mentions_pkey", columns: [t.messageId, t.userId] }),
    foreignKey({
      name: "message_mentions_message_fk",
      columns: [t.workspaceId, t.messageId],
      foreignColumns: [messages.workspaceId, messages.id],
    }).onDelete("cascade"),
  ],
);

/** Channels a guest invitation grants on acceptance (SCHEMA §4.10). */
export const invitationChannels = pgTable(
  "invitation_channels",
  {
    invitationId: uuid("invitation_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
  },
  (t) => [
    primaryKey({ name: "invitation_channels_pkey", columns: [t.invitationId, t.conversationId] }),
    foreignKey({
      name: "invitation_channels_invitation_fk",
      columns: [t.workspaceId, t.invitationId],
      foreignColumns: [invitations.workspaceId, invitations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "invitation_channels_conversation_fk",
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete("cascade"),
  ],
);
