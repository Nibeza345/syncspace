import {
  countConversationMembers,
  countOrganizationOwners,
  countWorkspaceOwners,
  type Executor,
  findConversation,
  getConversationMember,
  getMessageFacts,
  getOrganizationAccess,
  getOrganizationMemberRole,
  getWorkspaceAccess,
  getWorkspaceMemberRole,
} from "@syncspace/db";
import type {
  ConversationFacts,
  OrganizationFacts,
  OrgRole,
  WorkspaceFacts,
  WorkspaceRole,
} from "./rules.js";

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

export interface ConversationResource {
  kind: "conversation";
  workspaceId: string;
  conversationId: string;
  targetUserId?: string;
  messageId?: string;
  makesPrivate?: boolean;
}

/**
 * Facts for a conversation decision: the actor's workspace role, the live
 * conversation, the actor's membership and the member count, and, when
 * given, the target member and the message. A message that is not in this
 * conversation is reported as no conversation (404).
 */
export async function loadConversationFacts(
  db: Executor,
  actorId: string,
  resource: ConversationResource,
): Promise<ConversationFacts> {
  const { workspaceId, conversationId } = resource;
  const access = await getWorkspaceAccess(db, workspaceId, actorId);
  const row = access === null ? null : await findConversation(db, workspaceId, conversationId);
  const facts: ConversationFacts = {
    kind: "conversation",
    actorId,
    actorRole: access?.workspaceRole ?? null,
    conversation: null,
    isMember: false,
    memberCount: 0,
  };
  if (row === null || facts.actorRole === null) return facts;
  facts.conversation = {
    kind: row.kind,
    visibility: row.visibility,
    isDefault: row.isDefault,
    archived: row.archivedAt !== null,
    createdBy: row.createdBy,
  };
  facts.isMember = (await getConversationMember(db, workspaceId, conversationId, actorId)) !== null;
  facts.memberCount = await countConversationMembers(db, workspaceId, conversationId);
  if (resource.targetUserId !== undefined) {
    const role = await getWorkspaceMemberRole(db, workspaceId, resource.targetUserId);
    facts.target = {
      userId: resource.targetUserId,
      role,
      isMember:
        role !== null &&
        (await getConversationMember(db, workspaceId, conversationId, resource.targetUserId)) !==
          null,
    };
  }
  if (resource.messageId !== undefined) {
    const message = await getMessageFacts(db, workspaceId, conversationId, resource.messageId);
    if (message === null) facts.conversation = null;
    else facts.message = message;
  }
  if (resource.makesPrivate !== undefined) facts.makesPrivate = resource.makesPrivate;
  return facts;
}
