import { checkConversation, checkWorkspace, type ConversationFacts } from "@syncspace/authz";
import {
  type ConversationRow,
  countMembershipsOf,
  type Executor,
  lockConversation,
  resolveConversationWorkspace,
  type Transaction,
} from "@syncspace/db";
import { MESSAGING_LIMITS } from "@syncspace/contracts";
import { DomainError, denial, notFound } from "../errors.js";

/**
 * Policy checks for messaging services. Every decision is made by
 * `@syncspace/authz`; these only turn a denial into the API outcome.
 */

export async function requireWorkspacePermission(
  db: Executor,
  actorId: string,
  permission: string,
  workspaceId: string,
) {
  const result = await checkWorkspace(db, { userId: actorId }, permission, { workspaceId });
  if (!result.allowed) throw denial(result.reason, "workspace");
  return result.facts;
}

export interface ConversationCheck {
  workspaceId: string;
  conversationId: string;
  targetUserId?: string;
  messageId?: string;
  makesPrivate?: boolean;
}

export async function requireConversationPermission(
  db: Executor,
  actorId: string,
  permission: string,
  resource: ConversationCheck,
): Promise<ConversationFacts> {
  const result = await checkConversation(db, { userId: actorId }, permission, resource);
  if (!result.allowed) throw denial(result.reason, "conversation");
  return result.facts;
}

/** The workspace of a `/conversations/{id}` path, or 404. */
export async function workspaceOf(db: Executor, conversationId: string): Promise<string> {
  const workspaceId = await resolveConversationWorkspace(db, conversationId);
  if (workspaceId === null) throw notFound();
  return workspaceId;
}

/**
 * Locks the conversation row (or 404). Changes take this lock before reading
 * the facts they decide on, so the decision and the write see the same state.
 *
 * LOCK ORDER: organization → workspace → conversations in ascending ID. No
 * code path locks a workspace or organization after a conversation.
 */
export async function lockOrNotFound(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
): Promise<ConversationRow> {
  const row = await lockConversation(tx, workspaceId, conversationId);
  if (row === null) throw notFound();
  return row;
}

/** API §5: at most 500 conversation memberships per user per workspace. */
export async function assertMembershipRoom(
  db: Executor,
  workspaceId: string,
  userIds: readonly string[],
): Promise<void> {
  for (const userId of userIds) {
    if (
      (await countMembershipsOf(db, workspaceId, userId)) >=
      MESSAGING_LIMITS.membershipsPerUserPerWorkspace
    ) {
      throw new DomainError("LIMIT_REACHED", "Someone here is in too many conversations.", {
        limit: "membershipsPerUserPerWorkspace",
        max: MESSAGING_LIMITS.membershipsPerUserPerWorkspace,
      });
    }
  }
}
