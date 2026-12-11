/**
 * Authorization policy module (ADR 0005, docs/security/PERMISSIONS.md).
 *
 * `can(db, actor, permission, resource)` loads the facts from PostgreSQL and
 * applies the rules in `rules.ts`. It is the only code that turns roles and
 * memberships into decisions; a lint rule forbids comparing roles elsewhere.
 * The default is deny.
 */
import { type Executor, resolveConversationWorkspace } from "@syncspace/db";
import {
  type ConversationResource,
  loadConversationFacts,
  loadOrganizationFacts,
  loadWorkspaceFacts,
  type OrganizationResource,
  type WorkspaceResource,
} from "./facts.js";
import {
  type ConversationFacts,
  type Decision,
  decide,
  type OrganizationFacts,
  type SelfServicePermission,
  type WorkspaceFacts,
} from "./rules.js";

export * from "./rules.js";
export {
  type ConversationResource,
  loadConversationFacts,
  loadOrganizationFacts,
  loadWorkspaceFacts,
  type OrganizationResource,
  type WorkspaceResource,
} from "./facts.js";

export {
  checkConversationSubscriptions,
  checkWorkspaceSubscriptions,
  type ConversationSubscriptionCheck,
  type WorkspaceSubscriptionCheck,
} from "./subscriptions.js";

/** The authenticated caller. Authentication alone grants nothing. */
export interface Actor {
  userId: string;
}

/** The account or session owner a self-service action targets. */
export interface OwnedResource {
  kind?: "self";
  ownerId: string;
}

export type Resource =
  OwnedResource | OrganizationResource | WorkspaceResource | ConversationResource;

export type CheckResult<F> = Decision & { facts: F };

/**
 * Self-service decisions (PERMISSIONS §4.4) need no lookup: the owner comes
 * from the caller's own session or a row the caller already resolved.
 */
export function canSelf(
  actor: Actor,
  permission: SelfServicePermission | string,
  resource: OwnedResource,
): Decision {
  return decide(permission, { kind: "self", actorId: actor.userId, ownerId: resource.ownerId });
}

/** Loads the facts for a workspace resource and decides. */
export async function checkWorkspace(
  db: Executor,
  actor: Actor,
  permission: string,
  resource: Omit<WorkspaceResource, "kind">,
): Promise<CheckResult<WorkspaceFacts & { organizationId: string | null }>> {
  const facts = await loadWorkspaceFacts(db, actor.userId, { kind: "workspace", ...resource });
  return { ...decide(permission, facts), facts };
}

/** Loads the facts for an organization resource and decides. */
export async function checkOrganization(
  db: Executor,
  actor: Actor,
  permission: string,
  resource: Omit<OrganizationResource, "kind">,
): Promise<CheckResult<OrganizationFacts>> {
  const facts = await loadOrganizationFacts(db, actor.userId, {
    kind: "organization",
    ...resource,
  });
  return { ...decide(permission, facts), facts };
}

/**
 * Loads the facts for a conversation resource and decides. Without a
 * `workspaceId` (a `/conversations/{id}` path) the conversation's workspace
 * is resolved first; an unknown conversation is `not_found`.
 */
export async function checkConversation(
  db: Executor,
  actor: Actor,
  permission: string,
  resource: Omit<ConversationResource, "kind" | "workspaceId"> & { workspaceId?: string },
): Promise<CheckResult<ConversationFacts> & { workspaceId: string | null }> {
  const workspaceId =
    resource.workspaceId ?? (await resolveConversationWorkspace(db, resource.conversationId));
  if (workspaceId === null) {
    const facts: ConversationFacts = {
      kind: "conversation",
      actorId: actor.userId,
      actorRole: null,
      conversation: null,
      isMember: false,
      memberCount: 0,
    };
    return { ...decide(permission, facts), facts, workspaceId: null };
  }
  const facts = await loadConversationFacts(db, actor.userId, {
    ...resource,
    kind: "conversation",
    workspaceId,
  });
  return { ...decide(permission, facts), facts, workspaceId };
}

/** `can(db, actor, permission, resource) → allow | deny(reason)`. */
export async function can(
  db: Executor,
  actor: Actor,
  permission: string,
  resource: Resource,
): Promise<Decision> {
  if (resource.kind === "workspace") {
    const { kind: _kind, ...rest } = resource;
    const { facts: _facts, ...decision } = await checkWorkspace(db, actor, permission, rest);
    return decision;
  }
  if (resource.kind === "organization") {
    const { kind: _kind, ...rest } = resource;
    const { facts: _facts, ...decision } = await checkOrganization(db, actor, permission, rest);
    return decision;
  }
  if (resource.kind === "conversation") {
    const { kind: _kind, ...rest } = resource;
    const result = await checkConversation(db, actor, permission, rest);
    return result.allowed ? { allowed: true } : { allowed: false, reason: result.reason };
  }
  return canSelf(actor, permission, resource);
}
