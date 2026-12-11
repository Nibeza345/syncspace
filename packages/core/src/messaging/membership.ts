import { DEFAULT_CHANNEL_NAME } from "@syncspace/contracts";
import {
  addConversationMembers,
  type ConversationRow,
  deleteConversationMember,
  findDefaultChannel,
  getUserSummaries,
  insertConversation,
  lockConversation,
  lockConversations,
  lockMemberConversations,
  newId,
  softDeleteConversation,
  type Transaction,
} from "@syncspace/db";
import type { Emit } from "../events.js";
import { recordAudit } from "../tenancy/audit.js";
import { freshSummary, oneConversationView } from "./views.js";

/**
 * The messaging service interface for tenancy (ARCHITECTURE §5.2 rule 5):
 * workspace creation, joining and leaving call these, inside their own
 * transaction, never the messaging tables directly.
 *
 * LOCK ORDER: callers hold the organization and/or workspace row already;
 * these functions lock conversations only, in ascending ID.
 */

/** Creates the default channel (`general`, public) of a new workspace. */
export async function createDefaultChannel(
  tx: Transaction,
  workspaceId: string,
  createdBy: string,
): Promise<string> {
  const id = newId();
  await insertConversation(tx, {
    id,
    workspaceId,
    kind: "channel",
    visibility: "public",
    name: DEFAULT_CHANNEL_NAME,
    topic: null,
    isDefault: true,
    createdBy,
  });
  return id;
}

/** Adds users to a locked conversation at its head and emits the join events. */
async function addAndAnnounce(
  tx: Transaction,
  emit: Emit,
  row: ConversationRow,
  userIds: readonly string[],
  addedBy: string | null,
): Promise<string[]> {
  const added = await addConversationMembers(tx, row.workspaceId, row.id, userIds, {
    head: row.lastMessageSequence,
    addedBy,
  });
  if (added.length === 0) return added;
  const view = await oneConversationView(tx, row);
  const profiles = await getUserSummaries(tx, added);
  for (const userId of added) {
    const user = profiles.get(userId);
    if (user !== undefined) {
      emit({
        scope: "conversation",
        workspaceId: row.workspaceId,
        conversationId: row.id,
        t: "conversation.member_added",
        d: { conversationId: row.id, user },
      });
    }
    emit({
      scope: "user",
      userId,
      t: "conversation.joined",
      d: { summary: freshSummary(view, row.lastMessageSequence) },
    });
  }
  return added;
}

/**
 * Joins the workspace's default channel (idempotent). A workspace without a
 * live default channel is left as it is. Caller holds the workspace row.
 */
export async function joinDefaultChannel(
  tx: Transaction,
  emit: Emit,
  input: { workspaceId: string; userId: string; addedBy: string | null },
): Promise<boolean> {
  const found = await findDefaultChannel(tx, input.workspaceId);
  if (found === null) return false;
  // LOCK ORDER: workspace (held by the caller) → this conversation.
  const row = await lockConversation(tx, input.workspaceId, found.id);
  if (row === null) return false;
  await addAndAnnounce(tx, emit, row, [input.userId], input.addedBy);
  return true;
}

/**
 * Joins the granted channels that still apply: live, unarchived channels of
 * the workspace, locked in ascending ID. Returns the IDs joined (possibly
 * none). Caller holds the workspace row.
 */
export async function joinGrantedChannels(
  tx: Transaction,
  emit: Emit,
  input: {
    workspaceId: string;
    userId: string;
    channelIds: readonly string[];
    addedBy: string | null;
  },
): Promise<string[]> {
  // LOCK ORDER: workspace (held by the caller) → conversations ascending.
  const rows = await lockConversations(tx, input.workspaceId, input.channelIds);
  const usable = rows.filter((row) => row.kind === "channel" && row.archivedAt === null);
  const joined: string[] = [];
  for (const row of usable) {
    await addAndAnnounce(tx, emit, row, [input.userId], input.addedBy);
    joined.push(row.id);
  }
  return joined;
}

/**
 * Ends a user's conversation memberships when their workspace membership
 * ends (removal, leave, organization-member removal; SCHEMA §4.12, §5), in
 * the caller's transaction, before the workspace membership row goes:
 *
 * 1. lock every live conversation they belong to in those workspaces, in
 *    ascending ID, so no send, join or leave on them interleaves;
 * 2. soft-delete private channels whose only member they are, with an
 *    audit entry `conversation.orphan_deleted` each;
 * 3. delete their membership rows explicitly (the foreign-key cascade from
 *    `workspace_members` would too, in the same transaction).
 *
 * LOCK ORDER: caller holds the organization and/or workspace rows.
 */
export async function endConversationMemberships(
  tx: Transaction,
  emit: Emit,
  input: {
    workspaceIds: readonly string[];
    organizationId: string | null;
    userId: string;
    actorId: string | null;
  },
): Promise<{ orphanDeleted: string[] }> {
  const locked = await lockMemberConversations(tx, input.workspaceIds, input.userId);
  const orphanDeleted: string[] = [];
  for (const row of locked) {
    if (row.kind === "channel" && row.visibility === "private" && row.memberCount <= 1) {
      await softDeleteConversation(tx, row.workspaceId, row.id);
      await recordAudit(tx, {
        organizationId: input.organizationId,
        workspaceId: row.workspaceId,
        actorId: input.actorId,
        action: "conversation.orphan_deleted",
        targetType: "conversation",
        targetId: row.id,
        metadata: { formerMemberId: input.userId },
      });
      orphanDeleted.push(row.id);
      emit({
        scope: "conversation",
        workspaceId: row.workspaceId,
        conversationId: row.id,
        t: "conversation.deleted",
        d: { conversationId: row.id },
      });
      emit({ scope: "control", t: "conversation.revoked_all", d: { conversationId: row.id } });
    } else {
      emit({
        scope: "conversation",
        workspaceId: row.workspaceId,
        conversationId: row.id,
        t: "conversation.member_removed",
        d: { conversationId: row.id, userId: input.userId },
      });
    }
    await deleteConversationMember(tx, row.workspaceId, row.id, input.userId);
  }
  return { orphanDeleted };
}
