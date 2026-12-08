/**
 * Authorization policy module (ADR 0005, docs/security/PERMISSIONS.md).
 *
 * `can(db, actor, permission, resource)` loads the facts from PostgreSQL and
 * applies the rules in `rules.ts`. It is the only code that turns roles and
 * memberships into decisions; a lint rule forbids comparing roles elsewhere.
 * The default is deny.
 */
import type { Executor } from "@syncspace/db";
import {
  loadOrganizationFacts,
  loadWorkspaceFacts,
  type OrganizationResource,
  type WorkspaceResource,
} from "./facts.js";
import {
  type Decision,
  decide,
  type OrganizationFacts,
  type SelfServicePermission,
  type WorkspaceFacts,
} from "./rules.js";

export * from "./rules.js";
export {
  loadOrganizationFacts,
  loadWorkspaceFacts,
  type OrganizationResource,
  type WorkspaceResource,
} from "./facts.js";

/** The authenticated caller. Authentication alone grants nothing. */
export interface Actor {
  userId: string;
}

/** The account or session owner a self-service action targets. */
export interface OwnedResource {
  kind?: "self";
  ownerId: string;
}

export type Resource = OwnedResource | OrganizationResource | WorkspaceResource;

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
  return canSelf(actor, permission, resource);
}
