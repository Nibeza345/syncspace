import { decide } from "@syncspace/authz";
import { type Message, MESSAGING_LIMITS, type ReadState, toWire } from "@syncspace/contracts";
import {
  advanceReadPosition,
  conversationMembersAmong,
  type Executor,
  findConversation,
  findMessageByClientId,
  getMessage,
  insertMessage,
  listMessages as listMessageRows,
  listMessagesChangedAfter,
  newId,
  nextSequence,
  readStateOf,
  replaceMentions,
  tombstoneMessage,
  type Transaction,
  updateMessageBody,
} from "@syncspace/db";
import type { RepublishJob } from "@syncspace/jobs";
import type { ServiceContext } from "../context.js";
import { DomainError, denial, notFound } from "../errors.js";
import { transactionWithEvents } from "../events.js";
import { recordConversationAudit } from "./audit.js";
import { lockOrNotFound, requireConversationPermission, workspaceOf } from "./access.js";
import { messageEvent, messageView, parseMentions } from "./views.js";

/**
 * Messages (API.md §4.6, ADR 0009). Every write takes the conversation row
 * lock and nothing else: the row is the conversation's sequence counter, so
 * values are strictly increasing and gap-free in commit order, and one
 * "changed after N" query (`updated_sequence > N`) returns new messages,
 * edits and tombstones alike.
 */

/**
 * The validated mention set: tokens naming members of the conversation,
 * other than the author. Other tokens stay in the body as text.
 */
async function validMentions(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
  authorId: string,
  body: string,
): Promise<string[]> {
  const candidates = parseMentions(body).filter((id) => id !== authorId);
  const members = new Set(
    await conversationMembersAmong(tx, workspaceId, conversationId, candidates),
  );
  return candidates.filter((id) => members.has(id));
}

async function messageOrFail(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  messageId: string,
) {
  const row = await getMessage(db, workspaceId, conversationId, messageId);
  if (row === null) throw new Error("message not visible after write");
  return row;
}

/**
 * `POST /conversations/{id}/messages` (`message.send`). In one transaction:
 *
 * 1. `SELECT … FROM conversations WHERE workspace_id = $1 AND id = $2 AND
 *    deleted_at IS NULL FOR UPDATE` (the only lock; concurrent sends queue here);
 * 2. the policy facts, read under that lock (member, not archived);
 * 3. `SELECT` by `(conversation_id, author_id, client_message_id)`: a repeat
 *    returns the original message (`created: false`) and writes nothing;
 * 4. `UPDATE conversations SET last_sequence = last_sequence + 1,
 *    last_message_sequence = last_sequence + 1, last_message_at = now() …
 *    RETURNING last_sequence`;
 * 5. `INSERT INTO messages` with that value as `sequence` and `updated_sequence`;
 * 6. `INSERT INTO message_mentions` for members the body mentions;
 * 7. `UPDATE conversation_members SET last_read_sequence = greatest(…)` for the author;
 * 8. `COMMIT`, then publish `message.created` (with `seq`) and the author's `read.updated`.
 *
 * The idempotency key's unique index backs step 3 if anything bypassed the lock.
 */
export async function sendMessage(
  ctx: ServiceContext,
  conversationId: string,
  input: { clientMessageId: string; body: string },
): Promise<{ created: boolean; message: Message }> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  const authorId = ctx.actor.userId;
  const clientMessageId = input.clientMessageId.toLowerCase();
  return transactionWithEvents(ctx, async (tx, emit) => {
    await lockOrNotFound(tx, workspaceId, conversationId);
    await requireConversationPermission(tx, authorId, "message.send", {
      workspaceId,
      conversationId,
    });
    const existing = await findMessageByClientId(
      tx,
      workspaceId,
      conversationId,
      authorId,
      clientMessageId,
    );
    if (existing !== null) return { created: false, message: messageView(existing) };
    const sequence = await nextSequence(tx, workspaceId, conversationId, { newMessage: true });
    const id = newId();
    await insertMessage(tx, {
      id,
      workspaceId,
      conversationId,
      sequence,
      authorId,
      clientMessageId,
      body: input.body,
    });
    const mentions = await validMentions(tx, workspaceId, conversationId, authorId, input.body);
    await replaceMentions(tx, workspaceId, id, mentions);
    await advanceReadPosition(tx, workspaceId, conversationId, authorId, sequence);
    const row = await messageOrFail(tx, workspaceId, conversationId, id);
    emit(messageEvent(row));
    emit({
      scope: "user",
      userId: authorId,
      t: "read.updated",
      d: { conversationId, lastReadSequence: sequence, unreadCount: 0, mentionCount: 0 },
    });
    return { created: true, message: messageView(row) };
  });
}

/**
 * `PATCH /conversations/{id}/messages/{messageId}` (`message.edit`): the
 * author only, never an admin. Takes a new sequence as `updated_sequence`
 * and re-parses mentions. An edit to the same body changes nothing.
 */
export async function editMessage(
  ctx: ServiceContext,
  conversationId: string,
  messageId: string,
  body: string,
): Promise<Message> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  const actorId = ctx.actor.userId;
  return transactionWithEvents(ctx, async (tx, emit) => {
    await lockOrNotFound(tx, workspaceId, conversationId);
    await requireConversationPermission(tx, actorId, "message.edit", {
      workspaceId,
      conversationId,
      messageId,
    });
    const current = await messageOrFail(tx, workspaceId, conversationId, messageId);
    if (current.body === body) return messageView(current);
    const sequence = await nextSequence(tx, workspaceId, conversationId, { newMessage: false });
    await updateMessageBody(tx, workspaceId, conversationId, messageId, body, sequence);
    await replaceMentions(
      tx,
      workspaceId,
      messageId,
      await validMentions(tx, workspaceId, conversationId, actorId, body),
    );
    const row = await messageOrFail(tx, workspaceId, conversationId, messageId);
    emit(messageEvent(row));
    return messageView(row);
  });
}

/**
 * `DELETE /conversations/{id}/messages/{messageId}`: `message.delete.own`
 * for the author, `message.delete.any` for others' messages (owners and
 * admins, channels only, audited). Leaves a tombstone with a new
 * `updated_sequence`; deleting a tombstone returns it unchanged.
 */
export async function deleteMessage(
  ctx: ServiceContext,
  conversationId: string,
  messageId: string,
): Promise<Message> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  const actorId = ctx.actor.userId;
  return transactionWithEvents(ctx, async (tx, emit) => {
    await lockOrNotFound(tx, workspaceId, conversationId);
    // Load the facts once, then decide which form of the permission applies.
    const facts = await requireConversationPermission(tx, actorId, "conversation.read", {
      workspaceId,
      conversationId,
      messageId,
    });
    const own = facts.message?.authorId === actorId;
    const decision = decide(own ? "message.delete.own" : "message.delete.any", facts);
    if (!decision.allowed) throw denial(decision.reason, "conversation");
    const current = await messageOrFail(tx, workspaceId, conversationId, messageId);
    if (current.deletedAt !== null) return messageView(current);
    const sequence = await nextSequence(tx, workspaceId, conversationId, { newMessage: false });
    await tombstoneMessage(tx, workspaceId, conversationId, messageId, sequence, actorId);
    if (!own) {
      await recordConversationAudit(tx, {
        workspaceId,
        actorId,
        action: "message.deleted",
        targetId: conversationId,
        metadata: { messageId, authorId: current.authorId },
      });
    }
    const row = await messageOrFail(tx, workspaceId, conversationId, messageId);
    emit(messageEvent(row));
    return messageView(row);
  });
}

/**
 * `GET /conversations/{id}/messages` (`conversation.read`): history by
 * sequence, tombstones included. `before` pages back (newest first),
 * `after` pages forward (oldest first), neither gives the newest page.
 */
export async function listMessages(
  ctx: ServiceContext,
  conversationId: string,
  query: { before?: number | undefined; after?: number | undefined; limit: number },
): Promise<{ data: Message[]; hasMore: boolean; lastSequence: number }> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  await requireConversationPermission(ctx.db, ctx.actor.userId, "conversation.read", {
    workspaceId,
    conversationId,
  });
  const conversation = await findConversation(ctx.db, workspaceId, conversationId);
  if (conversation === null) throw notFound();
  const rows = await listMessageRows(ctx.db, workspaceId, conversationId, {
    before: query.before,
    after: query.after,
    limit: query.limit + 1,
  });
  return {
    data: rows.slice(0, query.limit).map(messageView),
    hasMore: rows.length > query.limit,
    lastSequence: conversation.lastSequence,
  };
}

/**
 * `GET /conversations/{id}/sync?after=N` (`conversation.read`): every
 * message whose `updated_sequence > N`, oldest change first; more than
 * 2,000 changes behind is `409 SYNC_RESET_REQUIRED`. `lastSequence` is read
 * before the changes, so a client that sets `localSeq` to the highest
 * `updatedSequence` it received never skips a change.
 */
export async function syncMessages(
  ctx: ServiceContext,
  conversationId: string,
  query: { after: number; limit: number },
): Promise<{ data: Message[]; lastSequence: number; hasMore: boolean }> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  await requireConversationPermission(ctx.db, ctx.actor.userId, "conversation.read", {
    workspaceId,
    conversationId,
  });
  const conversation = await findConversation(ctx.db, workspaceId, conversationId);
  if (conversation === null) throw notFound();
  const lastSequence = conversation.lastSequence;
  if (lastSequence - query.after > MESSAGING_LIMITS.syncResetAfter) {
    throw new DomainError(
      "SYNC_RESET_REQUIRED",
      "Too much has changed since then. Reload the conversation.",
      { lastSequence },
    );
  }
  const rows = await listMessagesChangedAfter(
    ctx.db,
    workspaceId,
    conversationId,
    query.after,
    query.limit + 1,
  );
  return {
    data: rows.slice(0, query.limit).map(messageView),
    lastSequence,
    hasMore: rows.length > query.limit,
  };
}

/**
 * `POST /conversations/{id}/read` (`conversation.mark_read`): one statement,
 * `greatest(current, least(sequence, last_message_sequence))`, so the read
 * position never moves backwards whatever the order of concurrent calls.
 */
export async function markRead(
  ctx: ServiceContext,
  conversationId: string,
  sequence: number,
): Promise<ReadState> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  const userId = ctx.actor.userId;
  return transactionWithEvents(ctx, async (tx, emit) => {
    await requireConversationPermission(tx, userId, "conversation.mark_read", {
      workspaceId,
      conversationId,
    });
    await advanceReadPosition(tx, workspaceId, conversationId, userId, sequence);
    const state = await readStateOf(tx, workspaceId, conversationId, userId);
    if (state === null) throw notFound();
    emit({ scope: "user", userId, t: "read.updated", d: { conversationId, ...state } });
    return state;
  });
}

/** At most this many changes are re-published by one job run. */
export const REPUBLISH_BATCH = 500;

/**
 * The `realtime.republish` job (ADR 0009, ADR 0011): publishes, from current
 * database state, every message of the conversation changed at or after
 * `fromSequence`, each as the event for its latest change with
 * `seq = updated_sequence`. Clients drop what they already applied by `seq`
 * (REALTIME_PROTOCOL §14), so republishing is harmless. Throws when Redis
 * still refuses, so pg-boss retries with backoff. Returns the number published.
 */
export async function republishConversationChanges(
  db: Executor,
  publish: (channel: string, message: string) => Promise<unknown>,
  job: RepublishJob,
): Promise<number> {
  const conversation = await findConversation(db, job.workspaceId, job.conversationId);
  // Deleted since: nobody may receive its events any more.
  if (conversation === null) return 0;
  const rows = await listMessagesChangedAfter(
    db,
    job.workspaceId,
    job.conversationId,
    job.fromSequence - 1,
    REPUBLISH_BATCH,
  );
  for (const row of rows) {
    const { channel, envelope } = toWire(messageEvent(row));
    await publish(channel, JSON.stringify(envelope));
  }
  return rows.length;
}
