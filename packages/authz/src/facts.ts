import {
  countOrganizationOwners,
  countWorkspaceOwners,
  type Executor,
  getOrganizationAccess,
  getOrganizationMemberRole,
  getWorkspaceAccess,
  getWorkspaceMemberRole,
} from "@syncspace/db";
import type { OrganizationFacts, OrgRole, WorkspaceFacts, WorkspaceRole } from "./rules.js";

/**
 * Fact loaders: primary-key lookups in PostgreSQL, run on every decision
 * (no cross-request cache). Pass a transaction that has locked the workspace
 * or organization row when the decision guards a change, so the facts cannot
 * move before the write.
 */

export interface WorkspaceResource {
  kind: "workspace";
  workspaceId: string;
  targetUserId?: string;
  newRole?: WorkspaceRole;
}

export interface OrganizationResource {
  kind: "organization";
  organizationId: string;
  targetUserId?: string;
  newRole?: OrgRole;
}

export async function loadWorkspaceFacts(
  db: Executor,
  actorId: string,
  resource: WorkspaceResource,
): Promise<WorkspaceFacts & { organizationId: string | null }> {
  const access = await getWorkspaceAccess(db, resource.workspaceId, actorId);
  if (access === null) {
    return {
      kind: "workspace",
      actorId,
      actorRole: null,
      actorOrgRole: null,
      ownerCount: 0,
      organizationId: null,
    };
  }
  const facts: WorkspaceFacts & { organizationId: string | null } = {
    kind: "workspace",
    actorId,
    actorRole: access.workspaceRole,
    actorOrgRole: access.orgRole,
    ownerCount: await countWorkspaceOwners(db, resource.workspaceId),
    organizationId: access.organizationId,
  };
  if (resource.targetUserId !== undefined) {
    facts.target = {
      userId: resource.targetUserId,
      role: await getWorkspaceMemberRole(db, resource.workspaceId, resource.targetUserId),
    };
  }
  if (resource.newRole !== undefined) facts.newRole = resource.newRole;
  return facts;
}

export async function loadOrganizationFacts(
  db: Executor,
  actorId: string,
  resource: OrganizationResource,
): Promise<OrganizationFacts> {
  const access = await getOrganizationAccess(db, resource.organizationId, actorId);
  if (access === null) {
    return { kind: "organization", actorId, actorRole: null, ownerCount: 0 };
  }
  const facts: OrganizationFacts = {
    kind: "organization",
    actorId,
    actorRole: access.orgRole,
    ownerCount: await countOrganizationOwners(db, resource.organizationId),
  };
  if (resource.targetUserId !== undefined) {
    facts.target = {
      userId: resource.targetUserId,
      role: await getOrganizationMemberRole(db, resource.organizationId, resource.targetUserId),
    };
  }
  if (resource.newRole !== undefined) facts.newRole = resource.newRole;
  return facts;
}
