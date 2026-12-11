import { and, asc, count, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Executor, Transaction } from "./client.js";
import { users } from "./schema/identity.js";
import {
  conversationMembers,
  conversations,
  invitationChannels,
  messageMentions,
  messages,
} from "./schema/messaging.js";
import { organizations, workspaceMembers, workspaces } from "./schema/tenancy.js";
import type { WorkspaceRole } from "./tenancy.js";

/**
 * Messaging repository (SCHEMA.md §4.10–§4.14). The only place that queries
 * these tables. Rules, as for tenancy:
 *
 * - every query filters by `workspace_id`. The one exception here is
 *   `resolveConversationWorkspace`, a primary-key lookup that finds which
 *   workspace a conversation in a `/conversations/{id}` path belongs to;
 *   every later query uses that workspace ID (SCHEMA §1). The gateway's
 *   batched equivalent for topic names is in `realtime.ts`;
 * - soft-deleted conversations, workspaces and organizations are invisible;
 * - functions take an `Executor`, so callers decide the transaction.
 *
 * LOCK ORDER (ARCHITECTURE §8.1), repeated at every lock helper: row locks
 * are always taken in this order: organization → workspace → conversations
 * in ascending ID. No code path locks a workspace or organization after a
 * conversation. Message sends lock only the conversation row.
 */

export type ConversationKind = "channel" | "dm" | "group_dm";
export type ConversationVisibility = "public" | "private";

export interface ConversationRow {
  id: string;
  workspaceId: string;
  kind: ConversationKind;
  visibility: ConversationVisibility;
  name: string | null;
  topic: string | null;
  isDefault: boolean;
  lastSequence: number;
  lastMessageSequence: number;
  lastMessageAt: Date | null;
  createdBy: string;
  createdAt: Date;
  archivedAt: Date | null;
}

const conversationColumns = {
  id: conversations.id,
  workspaceId: conversations.workspaceId,
  kind: conversations.kind,
  visibility: conversations.visibility,
  name: conversations.name,
  topic: conversations.topic,
  isDefault: conversations.isDefault,
  lastSequence: conversations.lastSequence,
  lastMessageSequence: conversations.lastMessageSequence,
  lastMessageAt: conversations.lastMessageAt,
  createdBy: conversations.createdBy,
  createdAt: conversations.createdAt,
  archivedAt: conversations.archivedAt,
};

const liveConversation = isNull(conversations.deletedAt);

/** Raw rows: bigint and count columns arrive as strings. */
const num = (value: unknown): number => Number(value);
const date = (value: unknown): Date => (value instanceof Date ? value : new Date(String(value)));
const dateOrNull = (value: unknown): Date | null =>
  value === null || value === undefined ? null : date(value);

// ---- resolving and locking conversations ------------------------------------

/**
 * Which workspace a live conversation belongs to (its workspace and
 * organization live too), by primary key. `null` for an unknown or deleted
 * conversation. The only lookup without a workspace filter (see above).
 */
export async function resolveConversationWorkspace(
  db: Executor,
  conversationId: string,
): Promise<string | null> {
  const rows = await db
    .select({ workspaceId: conversations.workspaceId })
    .from(conversations)
    .innerJoin(workspaces, eq(workspaces.id, conversations.workspaceId))
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .where(
      and(
        eq(conversations.id, conversationId),
        liveConversation,
        isNull(workspaces.deletedAt),
        isNull(organizations.deletedAt),
      ),
    )
    .limit(1);
  return rows[0]?.workspaceId ?? null;
}

/** A live conversation of the workspace, or null. */
export async function findConversation(
  db: Executor,
  workspaceId: string,
  conversationId: string,
): Promise<ConversationRow | null> {
  const rows = await db
    .select(conversationColumns)
    .from(conversations)
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        eq(conversations.id, conversationId),
        liveConversation,
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Locks one live conversation row for the rest of the transaction and
 * returns it, or null when it is missing or deleted. Message sends, edits
 * and deletes take this lock and no other: the row is the per-conversation
 * sequence counter (ADR 0009).
 *
 * LOCK ORDER: organization → workspace → conversations in ascending ID. No
 * code path locks a workspace or organization after a conversation. A
 * caller that needs several conversations uses `lockConversations`.
 */
export async function lockConversation(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
): Promise<ConversationRow | null> {
  const rows = await tx
    .select(conversationColumns)
    .from(conversations)
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        eq(conversations.id, conversationId),
        liveConversation,
      ),
    )
    .for("update");
  return rows[0] ?? null;
}

/**
 * Locks live conversations of one workspace, in ascending ID, and returns
 * those that exist.
 *
 * LOCK ORDER: organization → workspace → conversations in ascending ID. No
 * code path locks a workspace or organization after a conversation.
 */
export async function lockConversations(
  tx: Transaction,
  workspaceId: string,
  conversationIds: readonly string[],
): Promise<ConversationRow[]> {
  if (conversationIds.length === 0) return [];
  return tx
    .select(conversationColumns)
    .from(conversations)
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        inArray(conversations.id, [...conversationIds]),
        liveConversation,
      ),
    )
    .orderBy(asc(conversations.id))
    .for("update");
}

/**
 * Locks every live conversation the user is a member of in the given
 * workspaces, in ascending ID, with its member count. Used when a workspace
 * membership ends: the caller holds the organization and workspace rows
 * already, and holding these rows means no send, join or leave on them can
 * interleave with the cascade that removes the memberships.
 *
 * LOCK ORDER: organization → workspace → conversations in ascending ID. No
 * code path locks a workspace or organization after a conversation.
 */
export async function lockMemberConversations(
  tx: Transaction,
  workspaceIds: readonly string[],
  userId: string,
): Promise<(ConversationRow & { memberCount: number })[]> {
  if (workspaceIds.length === 0) return [];
  const locked = await tx
    .select(conversationColumns)
    .from(conversations)
    .innerJoin(
      conversationMembers,
      and(
        eq(conversationMembers.workspaceId, conversations.workspaceId),
        eq(conversationMembers.conversationId, conversations.id),
        eq(conversationMembers.userId, userId),
      ),
    )
    .where(and(inArray(conversations.workspaceId, [...workspaceIds]), liveConversation))
    .orderBy(asc(conversations.id))
    .for("update", { of: conversations });
  const result: (ConversationRow & { memberCount: number })[] = [];
  for (const row of locked) {
    result.push({
      ...row,
      memberCount: await countConversationMembers(tx, row.workspaceId, row.id),
    });
  }
  return result;
}

/** The live default channel of a workspace, or null (none was ever made, or it is deleted). */
export async function findDefaultChannel(
  db: Executor,
  workspaceId: string,
): Promise<ConversationRow | null> {
  const rows = await db
    .select(conversationColumns)
    .from(conversations)
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        eq(conversations.isDefault, true),
        liveConversation,
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

// ---- conversations -----------------------------------------------------------

export async function insertConversation(
  db: Executor,
  values: {
    id: string;
    workspaceId: string;
    kind: ConversationKind;
    visibility: ConversationVisibility;
    name: string | null;
    topic: string | null;
    isDefault?: boolean;
    dmKey?: string | null;
    createdBy: string;
  },
): Promise<void> {
  await db.insert(conversations).values(values);
}

/**
 * Inserts a DM or group DM unless one with the same key exists. Returns true
 * when this call created it (concurrent creators race on the unique index).
 */
export async function insertDmConversation(
  db: Executor,
  values: {
    id: string;
    workspaceId: string;
    kind: "dm" | "group_dm";
    dmKey: string;
    createdBy: string;
  },
): Promise<boolean> {
  const rows = await db
    .insert(conversations)
    .values({ ...values, visibility: "private", name: null, topic: null })
    .onConflictDoNothing({
      target: [conversations.workspaceId, conversations.dmKey],
      where: sql`${conversations.dmKey} IS NOT NULL`,
    })
    .returning({ id: conversations.id });
  return rows.length === 1;
}

/** The live DM or group DM with this participant key, or null. */
export async function findDmByKey(
  db: Executor,
  workspaceId: string,
  dmKey: string,
): Promise<ConversationRow | null> {
  const rows = await db
    .select(conversationColumns)
    .from(conversations)
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        eq(conversations.dmKey, dmKey),
        liveConversation,
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

/** Whether a live channel in the workspace already uses the name (case-insensitive). */
export async function isChannelNameTaken(
  db: Executor,
  workspaceId: string,
  name: string,
  exceptId?: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        eq(conversations.kind, "channel"),
        sql`lower(${conversations.name}) = lower(${name})`,
        liveConversation,
        exceptId === undefined ? undefined : sql`${conversations.id} <> ${exceptId}`,
      ),
    )
    .limit(1);
  return rows.length === 1;
}

/** Live channels in the workspace, for the limit of API §5. */
export async function countChannels(db: Executor, workspaceId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(conversations)
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        eq(conversations.kind, "channel"),
        liveConversation,
      ),
    );
  return rows[0]?.n ?? 0;
}

export async function updateConversation(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  changes: {
    name?: string | undefined;
    topic?: string | null | undefined;
    visibility?: ConversationVisibility | undefined;
  },
): Promise<void> {
  const set: Record<string, unknown> = { updatedAt: sql`now()` };
  if (changes.name !== undefined) set["name"] = changes.name;
  if (changes.topic !== undefined) set["topic"] = changes.topic;
  if (changes.visibility !== undefined) set["visibility"] = changes.visibility;
  await db
    .update(conversations)
    .set(set)
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        eq(conversations.id, conversationId),
        liveConversation,
      ),
    );
}

export async function setConversationArchived(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  archived: boolean,
): Promise<void> {
  await db
    .update(conversations)
    .set({ archivedAt: archived ? sql`now()` : null, updatedAt: sql`now()` })
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        eq(conversations.id, conversationId),
        liveConversation,
      ),
    );
}

export async function softDeleteConversation(
  db: Executor,
  workspaceId: string,
  conversationId: string,
): Promise<void> {
  await db
    .update(conversations)
    .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        eq(conversations.id, conversationId),
        liveConversation,
      ),
    );
}

/**
 * Takes the next value of the conversation's counter (ADR 0009). The caller
 * holds the conversation row lock. A new message also moves
 * `last_message_sequence` and `last_message_at`; an edit or a delete does not.
 */
export async function nextSequence(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
  options: { newMessage: boolean },
): Promise<number> {
  const rows = await tx
    .update(conversations)
    .set(
      options.newMessage
        ? {
            lastSequence: sql`${conversations.lastSequence} + 1`,
            lastMessageSequence: sql`${conversations.lastSequence} + 1`,
            lastMessageAt: sql`now()`,
          }
        : { lastSequence: sql`${conversations.lastSequence} + 1` },
    )
    .where(and(eq(conversations.workspaceId, workspaceId), eq(conversations.id, conversationId)))
    .returning({ lastSequence: conversations.lastSequence });
  const value = rows[0]?.lastSequence;
  if (value === undefined) throw new Error("conversation row vanished under its lock");
  return value;
}

// ---- conversation members ----------------------------------------------------

export interface ConversationMembership {
  lastReadSequence: number;
  joinedAt: Date;
}

export async function getConversationMember(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  userId: string,
): Promise<ConversationMembership | null> {
  const rows = await db
    .select({
      lastReadSequence: conversationMembers.lastReadSequence,
      joinedAt: conversationMembers.joinedAt,
    })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.workspaceId, workspaceId),
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, userId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function countConversationMembers(
  db: Executor,
  workspaceId: string,
  conversationId: string,
): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.workspaceId, workspaceId),
        eq(conversationMembers.conversationId, conversationId),
      ),
    );
  return rows[0]?.n ?? 0;
}

/** Conversation memberships the user holds in the workspace (API §5 limit). */
export async function countMembershipsOf(
  db: Executor,
  workspaceId: string,
  userId: string,
): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(conversationMembers)
    .where(
      and(eq(conversationMembers.workspaceId, workspaceId), eq(conversationMembers.userId, userId)),
    );
  return rows[0]?.n ?? 0;
}

/**
 * Adds memberships, skipping rows that exist. New rows start with
 * `last_read_sequence` at the given head, so nothing earlier is unread.
 * Returns the user IDs actually added.
 */
export async function addConversationMembers(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  userIds: readonly string[],
  options: { head: number; addedBy: string | null },
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const rows = await db
    .insert(conversationMembers)
    .values(
      userIds.map((userId) => ({
        conversationId,
        userId,
        workspaceId,
        lastReadSequence: options.head,
        lastReadAt: sql`now()`,
        addedBy: options.addedBy,
      })),
    )
    .onConflictDoNothing()
    .returning({ userId: conversationMembers.userId });
  return rows.map((row) => row.userId);
}

export async function deleteConversationMember(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  userId: string,
): Promise<boolean> {
  const rows = await db
    .delete(conversationMembers)
    .where(
      and(
        eq(conversationMembers.workspaceId, workspaceId),
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, userId),
      ),
    )
    .returning({ userId: conversationMembers.userId });
  return rows.length === 1;
}

/** The subset of `userIds` who are members of the conversation. */
export async function conversationMembersAmong(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  userIds: readonly string[],
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const rows = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.workspaceId, workspaceId),
        eq(conversationMembers.conversationId, conversationId),
        inArray(conversationMembers.userId, [...userIds]),
      ),
    );
  return rows.map((row) => row.userId);
}

/** Workspace roles of those `userIds` who are current workspace members. */
export async function workspaceRolesOf(
  db: Executor,
  workspaceId: string,
  userIds: readonly string[],
): Promise<Map<string, WorkspaceRole>> {
  if (userIds.length === 0) return new Map();
  const rows = await db
    .select({ userId: workspaceMembers.userId, role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        inArray(workspaceMembers.userId, [...userIds]),
      ),
    );
  return new Map(rows.map((row) => [row.userId, row.role]));
}

/** Current member IDs of several conversations (DM participants), keyed by conversation. */
export async function memberIdsOf(
  db: Executor,
  workspaceId: string,
  conversationIds: readonly string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (conversationIds.length === 0) return result;
  const rows = await db
    .select({
      conversationId: conversationMembers.conversationId,
      userId: conversationMembers.userId,
    })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.workspaceId, workspaceId),
        inArray(conversationMembers.conversationId, [...conversationIds]),
      ),
    )
    .orderBy(asc(conversationMembers.userId));
  for (const row of rows) {
    const list = result.get(row.conversationId) ?? [];
    list.push(row.userId);
    result.set(row.conversationId, list);
  }
  return result;
}

export interface ConversationMemberRow {
  userId: string;
  name: string;
  image: string | null;
  joinedAt: Date;
}

/** Keyset page of a conversation's members, by user ID. */
export async function listConversationMembers(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  page: { afterUserId?: string | undefined; limit: number },
): Promise<ConversationMemberRow[]> {
  return db
    .select({
      userId: conversationMembers.userId,
      name: users.name,
      image: users.image,
      joinedAt: conversationMembers.joinedAt,
    })
    .from(conversationMembers)
    .innerJoin(users, eq(users.id, conversationMembers.userId))
    .where(
      and(
        eq(conversationMembers.workspaceId, workspaceId),
        eq(conversationMembers.conversationId, conversationId),
        page.afterUserId === undefined
          ? undefined
          : gt(conversationMembers.userId, page.afterUserId),
      ),
    )
    .orderBy(asc(conversationMembers.userId))
    .limit(page.limit);
}

/**
 * User IDs who share at least one live conversation with the user in the
 * workspace (the guest member-list rule, PERMISSIONS §4.1), the user included.
 */
export async function usersSharingConversationsWith(
  db: Executor,
  workspaceId: string,
  userId: string,
): Promise<string[]> {
  const result = await db.execute(sql`
    SELECT DISTINCT other.user_id::text AS user_id
      FROM conversation_members mine
      JOIN conversations c
        ON c.workspace_id = mine.workspace_id AND c.id = mine.conversation_id
       AND c.deleted_at IS NULL
      JOIN conversation_members other
        ON other.workspace_id = mine.workspace_id AND other.conversation_id = mine.conversation_id
     WHERE mine.workspace_id = ${workspaceId} AND mine.user_id = ${userId}`);
  const ids = result.rows.map((row) => String(row["user_id"]));
  return ids.includes(userId) ? ids : [...ids, userId];
}

// ---- read state and counts ---------------------------------------------------

export interface ReadState {
  lastReadSequence: number;
  unreadCount: number;
  mentionCount: number;
}

/**
 * Unread messages (exact count: not deleted, not by the user, after the read
 * position) and those among them that mention the user. An index-only range
 * scan of `messages_conversation_sequence_key` (its INCLUDE columns), with a
 * primary-key probe of `message_mentions` per unread message.
 */
const countsSql = (workspaceId: unknown, conversationId: unknown, userId: string, after: unknown) =>
  sql`
    SELECT count(*)::int AS unread,
           count(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM message_mentions mm
              WHERE mm.workspace_id = m.workspace_id AND mm.message_id = m.id
                AND mm.user_id = ${userId}))::int AS mentions
      FROM messages m
     WHERE m.workspace_id = ${workspaceId} AND m.conversation_id = ${conversationId}
       AND m.sequence > ${after} AND m.deleted_at IS NULL AND m.author_id <> ${userId}`;

export async function readStateOf(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  userId: string,
): Promise<ReadState | null> {
  const member = await getConversationMember(db, workspaceId, conversationId, userId);
  if (member === null) return null;
  const result = await db.execute(
    countsSql(workspaceId, conversationId, userId, member.lastReadSequence),
  );
  const row = result.rows[0] ?? {};
  return {
    lastReadSequence: member.lastReadSequence,
    unreadCount: num(row["unread"] ?? 0),
    mentionCount: num(row["mentions"] ?? 0),
  };
}

/**
 * Moves the read position forward in one statement:
 * `greatest(current, least(sequence, last_message_sequence))`, so concurrent
 * calls in any order never move it backwards. Returns the new position, or
 * null when the user is not a member.
 */
export async function advanceReadPosition(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  userId: string,
  sequence: number,
): Promise<number | null> {
  const result = await db.execute(sql`
    UPDATE conversation_members cm
       SET last_read_sequence = GREATEST(cm.last_read_sequence, LEAST(${sequence}::bigint, c.last_message_sequence)),
           last_read_at = now()
      FROM conversations c
     WHERE cm.workspace_id = ${workspaceId} AND cm.conversation_id = ${conversationId}
       AND cm.user_id = ${userId}
       AND c.workspace_id = cm.workspace_id AND c.id = cm.conversation_id
    RETURNING cm.last_read_sequence::text AS last_read_sequence`);
  const row = result.rows[0];
  return row === undefined ? null : num(row["last_read_sequence"]);
}

export interface ConversationSummaryRow {
  conversation: ConversationRow;
  lastReadSequence: number;
  unreadCount: number;
  mentionCount: number;
}

function conversationFromRaw(row: Record<string, unknown>): ConversationRow {
  return {
    id: String(row["id"]),
    workspaceId: String(row["workspace_id"]),
    kind: row["kind"] as ConversationKind,
    visibility: row["visibility"] as ConversationVisibility,
    name: (row["name"] as string | null) ?? null,
    topic: (row["topic"] as string | null) ?? null,
    isDefault: row["is_default"] === true,
    lastSequence: num(row["last_sequence"]),
    lastMessageSequence: num(row["last_message_sequence"]),
    lastMessageAt: dateOrNull(row["last_message_at"]),
    createdBy: String(row["created_by"]),
    createdAt: date(row["created_at"]),
    archivedAt: dateOrNull(row["archived_at"]),
  };
}

/**
 * The user's live conversations in the workspace with read state, unread
 * and mention counts: one query, driven by `conversation_members_user_idx`,
 * with a lateral count per conversation (see `countsSql`). Optionally one
 * conversation only.
 */
export async function listConversationSummaries(
  db: Executor,
  workspaceId: string,
  userId: string,
  onlyConversationId?: string,
): Promise<ConversationSummaryRow[]> {
  const result = await db.execute(sql`
    SELECT c.id, c.workspace_id, c.kind, c.visibility, c.name, c.topic, c.is_default,
           c.last_sequence::text AS last_sequence,
           c.last_message_sequence::text AS last_message_sequence,
           c.last_message_at, c.created_by, c.created_at, c.archived_at,
           cm.last_read_sequence::text AS last_read_sequence,
           counts.unread, counts.mentions
      FROM conversation_members cm
      JOIN conversations c
        ON c.workspace_id = cm.workspace_id AND c.id = cm.conversation_id AND c.deleted_at IS NULL
      CROSS JOIN LATERAL (
        ${countsSql(sql`cm.workspace_id`, sql`cm.conversation_id`, userId, sql`cm.last_read_sequence`)}
      ) counts
     WHERE cm.workspace_id = ${workspaceId} AND cm.user_id = ${userId}
       ${onlyConversationId === undefined ? sql`` : sql`AND cm.conversation_id = ${onlyConversationId}`}
     ORDER BY c.is_default DESC, c.kind, c.name NULLS LAST, c.id`);
  return result.rows.map((row) => ({
    conversation: conversationFromRaw(row),
    lastReadSequence: num(row["last_read_sequence"]),
    unreadCount: num(row["unread"]),
    mentionCount: num(row["mentions"]),
  }));
}

export interface PublicChannelRow {
  conversation: ConversationRow;
  isMember: boolean;
  memberCount: number;
}

/**
 * Keyset page of the workspace's live public channels by name (names are
 * unique among live channels), served by `conversations_public_idx`.
 */
export async function listPublicChannels(
  db: Executor,
  workspaceId: string,
  userId: string,
  page: { afterName?: string | undefined; namePrefix?: string | undefined; limit: number },
): Promise<PublicChannelRow[]> {
  const prefix = page.namePrefix?.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
  const result = await db.execute(sql`
    SELECT c.id, c.workspace_id, c.kind, c.visibility, c.name, c.topic, c.is_default,
           c.last_sequence::text AS last_sequence,
           c.last_message_sequence::text AS last_message_sequence,
           c.last_message_at, c.created_by, c.created_at, c.archived_at,
           EXISTS (SELECT 1 FROM conversation_members me
                    WHERE me.workspace_id = c.workspace_id AND me.conversation_id = c.id
                      AND me.user_id = ${userId}) AS is_member,
           (SELECT count(*) FROM conversation_members cm
             WHERE cm.workspace_id = c.workspace_id AND cm.conversation_id = c.id)::int AS member_count
      FROM conversations c
     WHERE c.workspace_id = ${workspaceId} AND c.kind = 'channel' AND c.visibility = 'public'
       AND c.deleted_at IS NULL
       ${page.afterName === undefined ? sql`` : sql`AND c.name > ${page.afterName}`}
       ${prefix === undefined ? sql`` : sql`AND c.name LIKE ${`${prefix}%`}`}
     ORDER BY c.name
     LIMIT ${page.limit}`);
  return result.rows.map((row) => ({
    conversation: conversationFromRaw(row),
    isMember: row["is_member"] === true,
    memberCount: num(row["member_count"]),
  }));
}

/**
 * Live, unarchived channels of the workspace among `conversationIds`
 * (guest invitation grants that still apply).
 */
export async function liveUnarchivedChannels(
  db: Executor,
  workspaceId: string,
  conversationIds: readonly string[],
): Promise<ConversationRow[]> {
  if (conversationIds.length === 0) return [];
  return db
    .select(conversationColumns)
    .from(conversations)
    .where(
      and(
        eq(conversations.workspaceId, workspaceId),
        inArray(conversations.id, [...conversationIds]),
        eq(conversations.kind, "channel"),
        liveConversation,
        isNull(conversations.archivedAt),
      ),
    )
    .orderBy(asc(conversations.id));
}

// ---- invitation channel grants -------------------------------------------------

export async function insertInvitationChannels(
  db: Executor,
  workspaceId: string,
  invitationId: string,
  conversationIds: readonly string[],
): Promise<void> {
  if (conversationIds.length === 0) return;
  await db
    .insert(invitationChannels)
    .values(
      conversationIds.map((conversationId) => ({ workspaceId, invitationId, conversationId })),
    );
}

/** Channel grants of several invitations, keyed by invitation. */
export async function invitationChannelIds(
  db: Executor,
  workspaceId: string,
  invitationIds: readonly string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (invitationIds.length === 0) return result;
  const rows = await db
    .select({
      invitationId: invitationChannels.invitationId,
      conversationId: invitationChannels.conversationId,
    })
    .from(invitationChannels)
    .where(
      and(
        eq(invitationChannels.workspaceId, workspaceId),
        inArray(invitationChannels.invitationId, [...invitationIds]),
      ),
    )
    .orderBy(asc(invitationChannels.conversationId));
  for (const row of rows) {
    const list = result.get(row.invitationId) ?? [];
    list.push(row.conversationId);
    result.set(row.invitationId, list);
  }
  return result;
}

// ---- messages -------------------------------------------------------------------

export interface MessageRow {
  id: string;
  workspaceId: string;
  conversationId: string;
  sequence: number;
  updatedSequence: number;
  authorId: string;
  clientMessageId: string;
  body: string;
  mentions: string[];
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
}

const messageSelect = sql`
  SELECT m.id, m.workspace_id, m.conversation_id,
         m.sequence::text AS sequence, m.updated_sequence::text AS updated_sequence,
         m.author_id, m.client_message_id, m.body, m.created_at, m.edited_at, m.deleted_at,
         COALESCE((SELECT array_agg(mm.user_id::text ORDER BY mm.user_id)
                     FROM message_mentions mm
                    WHERE mm.workspace_id = m.workspace_id AND mm.message_id = m.id),
                  '{}'::text[]) AS mentions
    FROM messages m`;

function messageFromRaw(row: Record<string, unknown>): MessageRow {
  return {
    id: String(row["id"]),
    workspaceId: String(row["workspace_id"]),
    conversationId: String(row["conversation_id"]),
    sequence: num(row["sequence"]),
    updatedSequence: num(row["updated_sequence"]),
    authorId: String(row["author_id"]),
    clientMessageId: String(row["client_message_id"]),
    body: String(row["body"]),
    mentions: (row["mentions"] as string[] | null) ?? [],
    createdAt: date(row["created_at"]),
    editedAt: dateOrNull(row["edited_at"]),
    deletedAt: dateOrNull(row["deleted_at"]),
  };
}

export async function getMessage(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  messageId: string,
): Promise<MessageRow | null> {
  const result = await db.execute(sql`${messageSelect}
     WHERE m.workspace_id = ${workspaceId} AND m.conversation_id = ${conversationId}
       AND m.id = ${messageId}`);
  const row = result.rows[0];
  return row === undefined ? null : messageFromRaw(row);
}

/** The message an author already sent with this idempotency key, served by `messages_idempotency_key`. */
export async function findMessageByClientId(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  authorId: string,
  clientMessageId: string,
): Promise<MessageRow | null> {
  const result = await db.execute(sql`${messageSelect}
     WHERE m.workspace_id = ${workspaceId} AND m.conversation_id = ${conversationId}
       AND m.author_id = ${authorId} AND m.client_message_id = ${clientMessageId}`);
  const row = result.rows[0];
  return row === undefined ? null : messageFromRaw(row);
}

export async function insertMessage(
  tx: Transaction,
  values: {
    id: string;
    workspaceId: string;
    conversationId: string;
    sequence: number;
    authorId: string;
    clientMessageId: string;
    body: string;
  },
): Promise<void> {
  await tx.insert(messages).values({ ...values, updatedSequence: values.sequence });
}

export async function updateMessageBody(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
  messageId: string,
  body: string,
  updatedSequence: number,
): Promise<void> {
  await tx
    .update(messages)
    .set({ body, updatedSequence, editedAt: sql`now()` })
    .where(
      and(
        eq(messages.workspaceId, workspaceId),
        eq(messages.conversationId, conversationId),
        eq(messages.id, messageId),
      ),
    );
}

/** Turns a message into a tombstone: body erased, mentions removed (SCHEMA §4.13). */
export async function tombstoneMessage(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
  messageId: string,
  updatedSequence: number,
  deletedBy: string,
): Promise<void> {
  await tx
    .update(messages)
    .set({ body: "", updatedSequence, deletedAt: sql`now()`, deletedBy })
    .where(
      and(
        eq(messages.workspaceId, workspaceId),
        eq(messages.conversationId, conversationId),
        eq(messages.id, messageId),
      ),
    );
  await replaceMentions(tx, workspaceId, messageId, []);
}

/** Replaces the stored mention set of a message. */
export async function replaceMentions(
  tx: Transaction,
  workspaceId: string,
  messageId: string,
  userIds: readonly string[],
): Promise<void> {
  await tx
    .delete(messageMentions)
    .where(
      and(eq(messageMentions.workspaceId, workspaceId), eq(messageMentions.messageId, messageId)),
    );
  if (userIds.length > 0) {
    await tx
      .insert(messageMentions)
      .values(userIds.map((userId) => ({ messageId, userId, workspaceId })));
  }
}

/**
 * History by sequence (keyset, `messages_conversation_sequence_key`):
 * `before` gives older messages newest first, `after` newer messages oldest
 * first; neither gives the newest page. Tombstones included.
 */
export async function listMessages(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  page: { before?: number | undefined; after?: number | undefined; limit: number },
): Promise<MessageRow[]> {
  const ascending = page.after !== undefined;
  const result = await db.execute(sql`${messageSelect}
     WHERE m.workspace_id = ${workspaceId} AND m.conversation_id = ${conversationId}
       ${page.before === undefined ? sql`` : sql`AND m.sequence < ${page.before}`}
       ${page.after === undefined ? sql`` : sql`AND m.sequence > ${page.after}`}
     ORDER BY m.sequence ${ascending ? sql`ASC` : sql`DESC`}
     LIMIT ${page.limit}`);
  return result.rows.map(messageFromRaw);
}

/**
 * Everything that changed after N (ADR 0009): `updated_sequence > after`,
 * oldest change first, served by `messages_conversation_updated_idx`.
 */
export async function listMessagesChangedAfter(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  after: number,
  limit: number,
): Promise<MessageRow[]> {
  const result = await db.execute(sql`${messageSelect}
     WHERE m.workspace_id = ${workspaceId} AND m.conversation_id = ${conversationId}
       AND m.updated_sequence > ${after}
     ORDER BY m.updated_sequence ASC
     LIMIT ${limit}`);
  return result.rows.map(messageFromRaw);
}

/** The author and state of one message, for the policy (`message.edit`, `message.delete.*`). */
export async function getMessageFacts(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  messageId: string,
): Promise<{ authorId: string; deleted: boolean } | null> {
  const rows = await db
    .select({ authorId: messages.authorId, deletedAt: messages.deletedAt })
    .from(messages)
    .where(
      and(
        eq(messages.workspaceId, workspaceId),
        eq(messages.conversationId, conversationId),
        eq(messages.id, messageId),
      ),
    )
    .limit(1);
  const row = rows[0];
  return row === undefined ? null : { authorId: row.authorId, deleted: row.deletedAt !== null };
}
