import {
  checkConversationSubscriptions,
  checkWorkspaceSubscriptions,
  type ConversationSubscriptionCheck,
  type WorkspaceSubscriptionCheck,
} from "@syncspace/authz";
import { type Database, getSessionState, withConnection } from "@syncspace/db";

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
 *
 * The statements run one after another on ONE pool connection. Run
 * concurrently they would hold three connections per sweep, and a burst of
 * sweeps (after a Redis reconnect every connection is swept at once) could
 * drain the pool.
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
  db: Database,
  input: RevalidationInput,
): Promise<RevalidationResult> {
  const actor = { userId: input.userId };
  return withConnection(db, async (connection) => {
    const session = await getSessionState(connection, input.sessionId);
    const workspaces =
      input.workspaceIds.length === 0
        ? new Map<string, WorkspaceSubscriptionCheck>()
        : await checkWorkspaceSubscriptions(connection, actor, input.workspaceIds);
    const conversations =
      input.conversationIds.length === 0
        ? new Map<string, ConversationSubscriptionCheck>()
        : await checkConversationSubscriptions(connection, actor, input.conversationIds);
    return { session, workspaces, conversations };
  });
}
