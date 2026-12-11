import type {
  Conversation,
  ConversationSummary,
  Message,
  OutboundEvent,
} from "@syncspace/contracts";
import { type ConversationRow, type Executor, memberIdsOf, type MessageRow } from "@syncspace/db";

/** API.md §2 `Conversation`. `participantIds` only for DMs and group DMs. */
export function conversationView(
  row: ConversationRow,
  participantIds: string[] | null,
): Conversation {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind: row.kind,
    visibility: row.visibility,
    name: row.name,
    topic: row.topic,
    isDefault: row.isDefault,
    participantIds: row.kind === "channel" ? null : (participantIds ?? []),
    lastSequence: row.lastSequence,
    lastMessageSequence: row.lastMessageSequence,
    lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    archivedAt: row.archivedAt?.toISOString() ?? null,
  };
}

/** Views for several conversations, loading DM participants in one query. */
export async function conversationViews(
  db: Executor,
  workspaceId: string,
  rows: readonly ConversationRow[],
): Promise<Map<string, Conversation>> {
  const dmIds = rows.filter((row) => row.kind !== "channel").map((row) => row.id);
  const participants = await memberIdsOf(db, workspaceId, dmIds);
  return new Map(
    rows.map((row) => [row.id, conversationView(row, participants.get(row.id) ?? null)]),
  );
}

export async function oneConversationView(
  db: Executor,
  row: ConversationRow,
): Promise<Conversation> {
  const views = await conversationViews(db, row.workspaceId, [row]);
  const view = views.get(row.id);
  if (view === undefined) throw new Error("conversation view missing");
  return view;
}

/** API.md §2 `Message`. A tombstone has body "", no mentions and `deletedAt`. */
export function messageView(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversationId,
    sequence: row.sequence,
    updatedSequence: row.updatedSequence,
    authorId: row.authorId,
    clientMessageId: row.clientMessageId,
    body: row.deletedAt === null ? row.body : "",
    mentions: row.deletedAt === null ? row.mentions : [],
    createdAt: row.createdAt.toISOString(),
    editedAt: row.editedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
  };
}

/** A summary for someone who has just joined: read position at the head, nothing unread. */
export function freshSummary(conversation: Conversation, head: number): ConversationSummary {
  return { conversation, lastReadSequence: head, unreadCount: 0, mentionCount: 0 };
}

/** The durable event for a message's latest change, carrying its `seq` (REALTIME_PROTOCOL §6.2). */
export function messageEvent(row: MessageRow): OutboundEvent {
  const t =
    row.deletedAt !== null
      ? "message.deleted"
      : row.updatedSequence > row.sequence
        ? "message.updated"
        : "message.created";
  return {
    scope: "conversation",
    workspaceId: row.workspaceId,
    conversationId: row.conversationId,
    t,
    seq: row.updatedSequence,
    d: { message: messageView(row) },
  };
}

const MENTION = /<@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>/gi;

/** At most this many distinct mention tokens are considered per message. */
export const MAX_MENTIONS = 50;

/**
 * Mention tokens `<@userId>` in a body (API.md §4.6), lowercased and
 * de-duplicated, in order of appearance.
 */
export function parseMentions(body: string): string[] {
  const ids: string[] = [];
  for (const match of body.matchAll(MENTION)) {
    const id = (match[1] ?? "").toLowerCase();
    if (!ids.includes(id)) ids.push(id);
    if (ids.length === MAX_MENTIONS) break;
  }
  return ids;
}
