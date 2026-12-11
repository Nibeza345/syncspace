import { createHash } from "node:crypto";
import { conversationPermissionsOf } from "@syncspace/authz";
import {
  type Conversation,
  type ConversationMember,
  type ConversationPermission,
  type ConversationSummary,
  type CreateChannelRequest,
  MESSAGING_LIMITS,
  type PublicChannel,
  type UpdateChannelRequest,
} from "@syncspace/contracts";
import {
  addConversationMembers,
  conversationMembersAmong,
  countChannels,
  deleteConversationMember,
  type Executor,
  findConversation,
  findDmByKey,
  getConversationMember,
  getUserSummaries,
  insertConversation,
  insertDmConversation,
  isChannelNameTaken,
  listConversationMembers as listConversationMemberRows,
  listConversationSummaries,
  listPublicChannels,
  lockWorkspace,
  newId,
  setConversationArchived,
  softDeleteConversation,
  updateConversation as updateConversationRow,
  workspaceRolesOf,
} from "@syncspace/db";
import { type ServiceContext, decodeCursor, pageOf } from "../context.js";
import { DomainError, isForeignKeyViolation, isUniqueViolation, notFound } from "../errors.js";
import { type Emit, transactionWithEvents } from "../events.js";
import { recordConversationAudit } from "./audit.js";
import {
  assertMembershipRoom,
  lockOrNotFound,
  requireConversationPermission,
  requireWorkspacePermission,
  workspaceOf,
} from "./access.js";
import { conversationViews, freshSummary, oneConversationView } from "./views.js";

/**
 * Conversations (API.md §4.5): channels, DMs and group DMs, their members.
 * Changes lock the conversation row (LOCK ORDER: workspace before
 * conversation when both are needed) and re-read the policy facts under the
 * lock; events are published after commit (`transactionWithEvents`).
 */

const nameTaken = () =>
  new DomainError("NAME_TAKEN", "A channel with this name already exists.", {
    fields: { name: "A channel with this name already exists." },
  });

/** Channel-browse cursors carry the last channel name (names are unique among live channels). */
function encodeNameCursor(name: string): string {
  return Buffer.from(JSON.stringify({ n: name }), "utf8").toString("base64url");
}

function decodeNameCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { n?: unknown };
    if (typeof parsed.n === "string" && parsed.n.length <= 80) return parsed.n;
  } catch {
    // fall through
  }
  throw new DomainError("BAD_REQUEST", "The cursor is not valid.");
}

function summaryOf(
  views: Map<string, Conversation>,
  row: {
    conversation: { id: string };
    lastReadSequence: number;
    unreadCount: number;
    mentionCount: number;
  },
): ConversationSummary {
  const conversation = views.get(row.conversation.id);
  if (conversation === undefined) throw new Error("conversation view missing");
  return {
    conversation,
    lastReadSequence: row.lastReadSequence,
    unreadCount: row.unreadCount,
    mentionCount: row.mentionCount,
  };
}

/** The caller's summary of one conversation, or null when not a member. */
async function summaryFor(
  db: Executor,
  workspaceId: string,
  conversationId: string,
  userId: string,
): Promise<ConversationSummary | null> {
  const rows = await listConversationSummaries(db, workspaceId, userId, conversationId);
  const row = rows[0];
  if (row === undefined) return null;
  const views = await conversationViews(db, workspaceId, [row.conversation]);
  return summaryOf(views, row);
}

// ---- lists ------------------------------------------------------------------------

/**
 * `GET /workspaces/{id}/conversations` (`workspace.read`): every live
 * conversation the caller is a member of, with exact unread and mention
 * counts. Also the "heads" list a client refetches after reconnecting.
 */
export async function listMyConversations(
  ctx: ServiceContext,
  workspaceId: string,
): Promise<ConversationSummary[]> {
  await requireWorkspacePermission(ctx.db, ctx.actor.userId, "workspace.read", workspaceId);
  const rows = await listConversationSummaries(ctx.db, workspaceId, ctx.actor.userId);
  const views = await conversationViews(
    ctx.db,
    workspaceId,
    rows.map((row) => row.conversation),
  );
  return rows.map((row) => summaryOf(views, row));
}

/** `GET /workspaces/{id}/channels` (`channel.browse`): public channels by name. */
export async function browseChannels(
  ctx: ServiceContext,
  workspaceId: string,
  query: { limit: number; cursor?: string | undefined; query?: string | undefined },
): Promise<{ data: PublicChannel[]; nextCursor: string | null }> {
  await requireWorkspacePermission(ctx.db, ctx.actor.userId, "channel.browse", workspaceId);
  const rows = await listPublicChannels(ctx.db, workspaceId, ctx.actor.userId, {
    afterName: decodeNameCursor(query.cursor),
    namePrefix: query.query,
    limit: query.limit + 1,
  });
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  const views = await conversationViews(
    ctx.db,
    workspaceId,
    items.map((row) => row.conversation),
  );
  return {
    data: items.map((row) => ({
      conversation: views.get(row.conversation.id) as Conversation,
      isMember: row.isMember,
      memberCount: row.memberCount,
    })),
    nextCursor:
      rows.length > query.limit && last?.conversation.name != null
        ? encodeNameCursor(last.conversation.name)
        : null,
  };
}

// ---- creating ----------------------------------------------------------------------

/**
 * `POST /workspaces/{id}/channels` (`channel.create`). Locks the workspace
 * row (the 500-channel limit), creates the channel and adds the creator and
 * `memberIds`, each of whom must be a workspace member.
 */
export async function createChannel(
  ctx: ServiceContext,
  workspaceId: string,
  input: CreateChannelRequest,
): Promise<Conversation> {
  const actorId = ctx.actor.userId;
  try {
    return await transactionWithEvents(ctx, async (tx, emit) => {
      // LOCK ORDER: workspace; the new conversation needs no lock.
      if (!(await lockWorkspace(tx, workspaceId))) throw notFound();
      const facts = await requireWorkspacePermission(tx, actorId, "channel.create", workspaceId);
      if ((await countChannels(tx, workspaceId)) >= MESSAGING_LIMITS.channelsPerWorkspace) {
        throw new DomainError(
          "LIMIT_REACHED",
          "This workspace has the maximum number of channels.",
          {
            limit: "channelsPerWorkspace",
            max: MESSAGING_LIMITS.channelsPerWorkspace,
          },
        );
      }
      if (await isChannelNameTaken(tx, workspaceId, input.name)) throw nameTaken();
      const others = (input.memberIds ?? []).filter((id) => id !== actorId);
      const roles = await workspaceRolesOf(tx, workspaceId, others);
      if (roles.size !== others.length) throw notFound();
      const memberIds = [actorId, ...others];
      await assertMembershipRoom(tx, workspaceId, memberIds);
      const id = newId();
      await insertConversation(tx, {
        id,
        workspaceId,
        kind: "channel",
        visibility: input.visibility,
        name: input.name,
        topic: input.topic === undefined || input.topic === "" ? null : input.topic,
        createdBy: actorId,
      });
      await addConversationMembers(tx, workspaceId, id, memberIds, { head: 0, addedBy: actorId });
      await recordConversationAudit(tx, {
        organizationId: facts.organizationId,
        workspaceId,
        actorId,
        action: "conversation.created",
        targetId: id,
        metadata: { kind: "channel", visibility: input.visibility, name: input.name },
      });
      const row = await findConversation(tx, workspaceId, id);
      if (row === null) throw new Error("channel insert not visible");
      const view = await oneConversationView(tx, row);
      // Private channels are never announced on the workspace topic.
      if (row.visibility === "public") {
        emit({ scope: "workspace", workspaceId, t: "channel.created", d: { conversation: view } });
      }
      for (const userId of memberIds) {
        emit({
          scope: "user",
          userId,
          t: "conversation.joined",
          d: { summary: freshSummary(view, 0) },
        });
      }
      return view;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameTaken();
    throw error;
  }
}

/** Hex SHA-256 of the sorted participant IDs joined by commas (SCHEMA §4.11 `dm_key`). */
export function dmKeyOf(participantIds: readonly string[]): string {
  const sorted = [...new Set(participantIds.map((id) => id.toLowerCase()))].sort();
  return createHash("sha256").update(sorted.join(","), "utf8").digest("hex");
}

/**
 * `POST /workspaces/{id}/dms` (`dm.create`). One other participant makes a
 * `dm`, two to eight a `group_dm`. If the conversation for this participant
 * set exists it is returned (`created: false`) and the missing membership
 * row of every participant who is a current workspace member is restored at
 * the head (SCHEMA §4.12): nothing earlier counts as unread for them.
 */
export async function createDm(
  ctx: ServiceContext,
  workspaceId: string,
  userIds: readonly string[],
): Promise<{ created: boolean; conversation: Conversation }> {
  const actorId = ctx.actor.userId;
  if (userIds.some((id) => id.toLowerCase() === actorId)) {
    throw new DomainError("VALIDATION_FAILED", "Request body is invalid.", {
      fields: { userIds: "List the other people only, not yourself." },
    });
  }
  const participants = [actorId, ...userIds.map((id) => id.toLowerCase())].sort();
  const dmKey = dmKeyOf(participants);
  try {
    return await transactionWithEvents(ctx, async (tx, emit) => {
      await requireWorkspacePermission(tx, actorId, "dm.create", workspaceId);
      const roles = await workspaceRolesOf(tx, workspaceId, participants);
      // Every participant must be a current workspace member.
      if (roles.size !== participants.length) throw notFound();
      const created = await insertDmConversation(tx, {
        id: newId(),
        workspaceId,
        kind: participants.length === 2 ? "dm" : "group_dm",
        dmKey,
        createdBy: actorId,
      });
      const row = await findDmByKey(tx, workspaceId, dmKey);
      if (row === null) throw notFound();
      const present = new Set(
        await conversationMembersAmong(tx, workspaceId, row.id, participants),
      );
      const missing = participants.filter((id) => !present.has(id));
      await assertMembershipRoom(tx, workspaceId, missing);
      const added = await addConversationMembers(tx, workspaceId, row.id, missing, {
        head: row.lastMessageSequence,
        addedBy: actorId,
      });
      const view = await oneConversationView(tx, row);
      const profiles = await getUserSummaries(tx, added);
      for (const userId of added) {
        if (!created) {
          const user = profiles.get(userId);
          if (user !== undefined) {
            emit({
              scope: "conversation",
              workspaceId,
              conversationId: row.id,
              t: "conversation.member_added",
              d: { conversationId: row.id, user },
            });
          }
        }
        emit({
          scope: "user",
          userId,
          t: "conversation.joined",
          d: { summary: freshSummary(view, row.lastMessageSequence) },
        });
      }
      return { created, conversation: view };
    });
  } catch (error) {
    // A participant left the workspace between the check and the insert.
    if (isForeignKeyViolation(error)) throw notFound();
    throw error;
  }
}

// ---- one conversation ----------------------------------------------------------------

/**
 * `GET /conversations/{id}` (`conversation.read`), with what the caller may
 * do there: `permissions` is the policy's answer for this conversation
 * (a hint for the interface; every request is decided again).
 */
export async function getConversation(
  ctx: ServiceContext,
  conversationId: string,
): Promise<{
  conversation: Conversation;
  isMember: boolean;
  lastReadSequence: number | null;
  memberCount: number;
  permissions: ConversationPermission[];
}> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  const facts = await requireConversationPermission(ctx.db, ctx.actor.userId, "conversation.read", {
    workspaceId,
    conversationId,
  });
  const row = await findConversation(ctx.db, workspaceId, conversationId);
  if (row === null) throw notFound();
  const member = await getConversationMember(ctx.db, workspaceId, conversationId, ctx.actor.userId);
  return {
    conversation: await oneConversationView(ctx.db, row),
    isMember: member !== null,
    lastReadSequence: member?.lastReadSequence ?? null,
    memberCount: facts.memberCount,
    permissions: conversationPermissionsOf(facts),
  };
}

/** Events for a changed channel: the conversation topic, and the workspace topic for public channels. */
function announceChannelChange(emit: Emit, view: Conversation, wasPublic: boolean): void {
  emit({
    scope: "conversation",
    workspaceId: view.workspaceId,
    conversationId: view.id,
    t: "conversation.updated",
    d: { conversation: view },
  });
  if (view.visibility === "public") {
    emit({
      scope: "workspace",
      workspaceId: view.workspaceId,
      t: "channel.updated",
      d: { conversation: view },
    });
  } else if (wasPublic) {
    // Made private: it disappears from the browse list.
    emit({
      scope: "workspace",
      workspaceId: view.workspaceId,
      t: "channel.removed",
      d: { conversationId: view.id },
    });
  }
}

/** `PATCH /conversations/{id}` (`channel.update`). Public → private only. */
export async function updateChannel(
  ctx: ServiceContext,
  conversationId: string,
  changes: UpdateChannelRequest,
): Promise<Conversation> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  try {
    return await transactionWithEvents(ctx, async (tx, emit) => {
      const before = await lockOrNotFound(tx, workspaceId, conversationId);
      const makesPrivate = changes.visibility === "private" && before.visibility === "public";
      await requireConversationPermission(tx, ctx.actor.userId, "channel.update", {
        workspaceId,
        conversationId,
        makesPrivate,
      });
      if (
        changes.name !== undefined &&
        changes.name !== before.name &&
        (await isChannelNameTaken(tx, workspaceId, changes.name, conversationId))
      ) {
        throw nameTaken();
      }
      const topic =
        changes.topic === undefined ? undefined : changes.topic === "" ? null : changes.topic;
      await updateConversationRow(tx, workspaceId, conversationId, {
        name: changes.name,
        topic,
        visibility: changes.visibility,
      });
      const after = await findConversation(tx, workspaceId, conversationId);
      if (after === null) throw notFound();
      await recordConversationAudit(tx, {
        workspaceId,
        actorId: ctx.actor.userId,
        action: "conversation.updated",
        targetId: conversationId,
        metadata: {
          before: { name: before.name, topic: before.topic, visibility: before.visibility },
          after: { name: after.name, topic: after.topic, visibility: after.visibility },
        },
      });
      const view = await oneConversationView(tx, after);
      announceChannelChange(emit, view, before.visibility === "public");
      return view;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameTaken();
    throw error;
  }
}

/** `POST /conversations/{id}/archive` and `/unarchive` (`channel.archive`). Idempotent. */
export async function setChannelArchived(
  ctx: ServiceContext,
  conversationId: string,
  archived: boolean,
): Promise<Conversation> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  return transactionWithEvents(ctx, async (tx, emit) => {
    const before = await lockOrNotFound(tx, workspaceId, conversationId);
    await requireConversationPermission(tx, ctx.actor.userId, "channel.archive", {
      workspaceId,
      conversationId,
    });
    if ((before.archivedAt !== null) === archived) return oneConversationView(tx, before);
    await setConversationArchived(tx, workspaceId, conversationId, archived);
    await recordConversationAudit(tx, {
      workspaceId,
      actorId: ctx.actor.userId,
      action: archived ? "conversation.archived" : "conversation.unarchived",
      targetId: conversationId,
      metadata: {},
    });
    const after = await findConversation(tx, workspaceId, conversationId);
    if (after === null) throw notFound();
    const view = await oneConversationView(tx, after);
    announceChannelChange(emit, view, before.visibility === "public");
    return view;
  });
}

/** `DELETE /conversations/{id}` (`channel.delete`): soft delete; subscriptions revoked. */
export async function deleteChannel(ctx: ServiceContext, conversationId: string): Promise<void> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  await transactionWithEvents(ctx, async (tx, emit) => {
    const row = await lockOrNotFound(tx, workspaceId, conversationId);
    await requireConversationPermission(tx, ctx.actor.userId, "channel.delete", {
      workspaceId,
      conversationId,
    });
    await softDeleteConversation(tx, workspaceId, conversationId);
    await recordConversationAudit(tx, {
      workspaceId,
      actorId: ctx.actor.userId,
      action: "conversation.deleted",
      targetId: conversationId,
      metadata: { name: row.name, visibility: row.visibility },
    });
    emit({
      scope: "conversation",
      workspaceId,
      conversationId,
      t: "conversation.deleted",
      d: { conversationId },
    });
    if (row.visibility === "public") {
      emit({ scope: "workspace", workspaceId, t: "channel.removed", d: { conversationId } });
    }
    emit({ scope: "control", t: "conversation.revoked_all", d: { conversationId } });
  });
}

// ---- membership -------------------------------------------------------------------------

/** `POST /conversations/{id}/join` (`channel.join`): public channels, at the head. */
export async function joinChannel(
  ctx: ServiceContext,
  conversationId: string,
): Promise<ConversationSummary> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  const userId = ctx.actor.userId;
  return transactionWithEvents(ctx, async (tx, emit) => {
    const row = await lockOrNotFound(tx, workspaceId, conversationId);
    const facts = await requireConversationPermission(tx, userId, "channel.join", {
      workspaceId,
      conversationId,
    });
    if (facts.isMember) {
      throw new DomainError("ALREADY_MEMBER", "You are already a member of this channel.");
    }
    await assertMembershipRoom(tx, workspaceId, [userId]);
    await addConversationMembers(tx, workspaceId, conversationId, [userId], {
      head: row.lastMessageSequence,
      addedBy: userId,
    });
    const view = await oneConversationView(tx, row);
    const profile = (await getUserSummaries(tx, [userId])).get(userId);
    if (profile !== undefined) {
      emit({
        scope: "conversation",
        workspaceId,
        conversationId,
        t: "conversation.member_added",
        d: { conversationId, user: profile },
      });
    }
    const summary = freshSummary(view, row.lastMessageSequence);
    emit({ scope: "user", userId, t: "conversation.joined", d: { summary } });
    return summary;
  });
}

function announceRemoval(emit: Emit, workspaceId: string, conversationId: string, userId: string) {
  emit({
    scope: "conversation",
    workspaceId,
    conversationId,
    t: "conversation.member_removed",
    d: { conversationId, userId },
  });
  emit({ scope: "user", userId, t: "conversation.left", d: { conversationId } });
  emit({ scope: "control", t: "conversation.access_revoked", d: { conversationId, userId } });
}

/**
 * `POST /conversations/{id}/leave` (`channel.leave`). The member count is
 * read under the conversation row lock, so two last members cannot both
 * leave a private channel (`LAST_MEMBER`).
 */
export async function leaveChannel(ctx: ServiceContext, conversationId: string): Promise<void> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  const userId = ctx.actor.userId;
  await transactionWithEvents(ctx, async (tx, emit) => {
    await lockOrNotFound(tx, workspaceId, conversationId);
    await requireConversationPermission(tx, userId, "channel.leave", {
      workspaceId,
      conversationId,
    });
    await deleteConversationMember(tx, workspaceId, conversationId, userId);
    announceRemoval(emit, workspaceId, conversationId, userId);
  });
}

/** `GET /conversations/{id}/members` (`conversation.read`). */
export async function listConversationMembers(
  ctx: ServiceContext,
  conversationId: string,
  query: { limit: number; cursor?: string | undefined },
): Promise<{ data: ConversationMember[]; nextCursor: string | null }> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  await requireConversationPermission(ctx.db, ctx.actor.userId, "conversation.read", {
    workspaceId,
    conversationId,
  });
  const after = decodeCursor(query.cursor);
  if (after === null) throw new DomainError("BAD_REQUEST", "The cursor is not valid.");
  const rows = await listConversationMemberRows(ctx.db, workspaceId, conversationId, {
    afterUserId: after,
    limit: query.limit + 1,
  });
  const page = pageOf(rows, query.limit, (row) => row.userId);
  return {
    data: page.items.map((row) => ({
      user: { id: row.userId, name: row.name, image: row.image },
      joinedAt: row.joinedAt.toISOString(),
    })),
    nextCursor: page.nextCursor,
  };
}

/**
 * `POST /conversations/{id}/members` (`channel.member.add`). Every target
 * must be a workspace member (404 otherwise); existing members are skipped.
 */
export async function addChannelMembers(
  ctx: ServiceContext,
  conversationId: string,
  userIds: readonly string[],
): Promise<{ added: string[] }> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  const actorId = ctx.actor.userId;
  try {
    return await transactionWithEvents(ctx, async (tx, emit) => {
      const row = await lockOrNotFound(tx, workspaceId, conversationId);
      await requireConversationPermission(tx, actorId, "channel.member.add", {
        workspaceId,
        conversationId,
      });
      const ids = userIds.map((id) => id.toLowerCase());
      const roles = await workspaceRolesOf(tx, workspaceId, ids);
      if (roles.size !== ids.length) throw notFound();
      const present = new Set(await conversationMembersAmong(tx, workspaceId, conversationId, ids));
      const missing = ids.filter((id) => !present.has(id));
      await assertMembershipRoom(tx, workspaceId, missing);
      const added = await addConversationMembers(tx, workspaceId, conversationId, missing, {
        head: row.lastMessageSequence,
        addedBy: actorId,
      });
      if (added.length === 0) return { added };
      await recordConversationAudit(tx, {
        workspaceId,
        actorId,
        action: "conversation.members_added",
        targetId: conversationId,
        metadata: { userIds: added },
      });
      const view = await oneConversationView(tx, row);
      const profiles = await getUserSummaries(tx, added);
      for (const userId of added) {
        const user = profiles.get(userId);
        if (user !== undefined) {
          emit({
            scope: "conversation",
            workspaceId,
            conversationId,
            t: "conversation.member_added",
            d: { conversationId, user },
          });
        }
        emit({
          scope: "user",
          userId,
          t: "conversation.joined",
          d: { summary: freshSummary(view, row.lastMessageSequence) },
        });
      }
      return { added };
    });
  } catch (error) {
    if (isForeignKeyViolation(error)) throw notFound();
    throw error;
  }
}

/** `DELETE /conversations/{id}/members/{userId}` (`channel.member.remove`). */
export async function removeChannelMember(
  ctx: ServiceContext,
  conversationId: string,
  userId: string,
): Promise<void> {
  const workspaceId = await workspaceOf(ctx.db, conversationId);
  await transactionWithEvents(ctx, async (tx, emit) => {
    await lockOrNotFound(tx, workspaceId, conversationId);
    await requireConversationPermission(tx, ctx.actor.userId, "channel.member.remove", {
      workspaceId,
      conversationId,
      targetUserId: userId,
    });
    await deleteConversationMember(tx, workspaceId, conversationId, userId);
    await recordConversationAudit(tx, {
      workspaceId,
      actorId: ctx.actor.userId,
      action: "conversation.member_removed",
      targetId: conversationId,
      metadata: { userId },
    });
    announceRemoval(emit, workspaceId, conversationId, userId);
  });
}

/** The caller's summary of a conversation they belong to (for responses). */
export async function conversationSummaryFor(
  ctx: ServiceContext,
  workspaceId: string,
  conversationId: string,
): Promise<ConversationSummary> {
  const summary = await summaryFor(ctx.db, workspaceId, conversationId, ctx.actor.userId);
  if (summary === null) throw notFound();
  return summary;
}
