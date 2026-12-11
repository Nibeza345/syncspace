import {
  checkConversationSubscriptions,
  checkWorkspaceSubscriptions,
  type ConversationSubscriptionCheck,
  type WorkspaceSubscriptionCheck,
} from "@syncspace/authz";
import { type Executor, getSessionState } from "@syncspace/db";

/**
 * The revalidation query set (REALTIME_PROTOCOL §9, ROADMAP M3 criterion
 * 18): everything one connection needs re-checked, in at most THREE
 * statements whatever the number of subscriptions:
 *
 * 1. the session row (exists, owner, expiry);
 * 2. one set-based statement for every subscribed workspace (membership and
 *    role → `realtime.subscribe.workspace`);
 * 3. one set-based statement for every subscribed conversation (membership
 *    and role → `realtime.subscribe.conversation`, plus `last_sequence` for
 *    head hints).
 *
 * Statements 2 and 3 are skipped when the connection holds no topic of that
 * kind. The decisions are made by `@syncspace/authz`.
 */

export interface RevalidationInput {
  userId: string;
  sessionId: string;
  workspaceIds: readonly string[];
  conversationIds: readonly string[];
}

export interface RevalidationResult {
  /** `null`: the session row is gone. */
  session: { userId: string; expiresAt: Date } | null;
  workspaces: Map<string, WorkspaceSubscriptionCheck>;
  conversations: Map<string, ConversationSubscriptionCheck>;
}

export async function revalidate(
  db: Executor,
  input: RevalidationInput,
): Promise<RevalidationResult> {
  const actor = { userId: input.userId };
  const [session, workspaces, conversations] = await Promise.all([
    getSessionState(db, input.sessionId),
    input.workspaceIds.length === 0
      ? new Map<string, WorkspaceSubscriptionCheck>()
      : checkWorkspaceSubscriptions(db, actor, input.workspaceIds),
    input.conversationIds.length === 0
      ? new Map<string, ConversationSubscriptionCheck>()
      : checkConversationSubscriptions(db, actor, input.conversationIds),
  ]);
  return { session, workspaces, conversations };
}
