import { type Executor, getConversationAccessMany, getWorkspaceAccessMany } from "@syncspace/db";
import {
  type ConversationFacts,
  type Decision,
  decide,
  seesRestrictedMemberList,
  type WorkspaceFacts,
} from "./rules.js";
import type { Actor } from "./index.js";

/**
 * Subscription decisions for the realtime gateway (REALTIME_PROTOCOL §9,
 * PERMISSIONS §4.1 and §4.2), for many topics at once. The same rules as
 * `checkWorkspace` and `checkConversation` — `decide` over facts read from
 * PostgreSQL now — but the facts for all topics of one kind come from ONE
 * statement, so a subscribe frame with 200 topics and a revalidation sweep
 * over 500 subscriptions cost the same number of statements as one topic.
 *
 * Only the facts these two permissions read are loaded: owner and member
 * counts are left at zero, and no rule for `realtime.subscribe.*` looks at
 * them (`test/matrix.test.ts` covers both permissions for every role).
 */

export interface WorkspaceSubscriptionCheck {
  decision: Decision;
  /**
   * The member list this user may see is restricted (guests), so the
   * gateway filters workspace events about other people (§6.3).
   */
  restricted: boolean;
}

/** `realtime.subscribe.workspace` for each workspace ID; every ID gets an answer. */
export async function checkWorkspaceSubscriptions(
  db: Executor,
  actor: Actor,
  workspaceIds: readonly string[],
): Promise<Map<string, WorkspaceSubscriptionCheck>> {
  const access = await getWorkspaceAccessMany(db, actor.userId, workspaceIds);
  const out = new Map<string, WorkspaceSubscriptionCheck>();
  for (const workspaceId of workspaceIds) {
    const row = access.get(workspaceId);
    const facts: WorkspaceFacts = {
      kind: "workspace",
      actorId: actor.userId,
      actorRole: row?.workspaceRole ?? null,
      actorOrgRole: row?.orgRole ?? null,
      ownerCount: 0,
    };
    out.set(workspaceId, {
      decision: decide("realtime.subscribe.workspace", facts),
      restricted: seesRestrictedMemberList(facts),
    });
  }
  return out;
}

export interface ConversationSubscriptionCheck {
  decision: Decision;
  /** The conversation's workspace; null when it is outside the actor's view. */
  workspaceId: string | null;
  /** The conversation's head (`last_sequence`) when allowed, otherwise 0. */
  lastSequence: number;
}

/** `realtime.subscribe.conversation` for each conversation ID; every ID gets an answer. */
export async function checkConversationSubscriptions(
  db: Executor,
  actor: Actor,
  conversationIds: readonly string[],
): Promise<Map<string, ConversationSubscriptionCheck>> {
  const access = await getConversationAccessMany(db, actor.userId, conversationIds);
  const out = new Map<string, ConversationSubscriptionCheck>();
  for (const conversationId of conversationIds) {
    const row = access.get(conversationId);
    const facts: ConversationFacts = {
      kind: "conversation",
      actorId: actor.userId,
      actorRole: row?.workspaceRole ?? null,
      conversation:
        row === undefined || row.workspaceRole === null
          ? null
          : {
              kind: row.kind,
              visibility: row.visibility,
              isDefault: row.isDefault,
              archived: row.archived,
              createdBy: row.createdBy,
            },
      isMember: row?.isMember ?? false,
      memberCount: 0,
    };
    const decision = decide("realtime.subscribe.conversation", facts);
    out.set(conversationId, {
      decision,
      workspaceId: decision.allowed ? (row?.workspaceId ?? null) : null,
      lastSequence: decision.allowed ? (row?.lastSequence ?? 0) : 0,
    });
  }
  return out;
}
