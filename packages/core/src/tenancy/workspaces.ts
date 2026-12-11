import {
  checkWorkspace,
  joinsDefaultChannel,
  seesMemberEmails,
  seesRestrictedMemberList,
  type WorkspaceFacts,
  workspaceMemberActions,
  workspacePermissionsOf,
} from "@syncspace/authz";
import type {
  AuditEntry,
  UpdateWorkspaceRequest,
  WorkspaceDetail,
  WorkspaceMember,
  WorkspaceRole,
} from "@syncspace/contracts";
import {
  deleteWorkspaceMember,
  type Executor,
  findWorkspace,
  getWorkspaceMember,
  isWorkspaceSlugTaken,
  listAuditEntries,
  listWorkspaceMembers,
  lockWorkspace,
  makeWorkspaceOwner,
  setWorkspaceMemberRole,
  softDeleteWorkspace,
  type Transaction,
  updateWorkspace as updateWorkspaceRow,
  usersSharingConversationsWith,
  type WorkspaceMemberRow,
  type WorkspaceRow,
} from "@syncspace/db";
import { type ServiceContext, decodeCursor, pageOf } from "../context.js";
import { DomainError, denial, isUniqueViolation, notFound } from "../errors.js";
import { type Emit, transactionWithEvents } from "../events.js";
import { endConversationMemberships, joinDefaultChannel } from "../messaging/membership.js";
import { auditEntryView, recordAudit } from "./audit.js";

/**
 * Workspaces and their members (API.md §4.3). Every decision goes through
 * `@syncspace/authz`; changes lock the workspace row first and re-read the
 * facts inside that transaction, so concurrent changes cannot break the
 * last-owner invariant (PERMISSIONS §5 rule 5).
 */

type Facts = WorkspaceFacts & { organizationId: string | null };

async function require(
  db: Executor,
  actorId: string,
  permission: string,
  resource: { workspaceId: string; targetUserId?: string; newRole?: WorkspaceRole },
): Promise<Facts> {
  const result = await checkWorkspace(db, { userId: actorId }, permission, resource);
  if (!result.allowed) throw denial(result.reason, "workspace");
  return result.facts;
}

/** Locks the workspace row, or answers 404 for a missing or deleted workspace. */
async function lock(tx: Transaction, workspaceId: string): Promise<void> {
  if (!(await lockWorkspace(tx, workspaceId))) throw notFound();
}

export function workspaceView(
  row: WorkspaceRow,
  role: WorkspaceRole,
  facts: WorkspaceFacts,
): WorkspaceDetail {
  return {
    id: row.id,
    organizationId: row.organizationId,
    organizationName: row.organizationName,
    name: row.name,
    slug: row.slug,
    role,
    createdAt: row.createdAt.toISOString(),
    permissions: workspacePermissionsOf(facts),
  };
}

function memberView(row: WorkspaceMemberRow, facts: WorkspaceFacts): WorkspaceMember {
  return {
    user: {
      id: row.userId,
      name: row.name,
      image: row.image,
      ...(seesMemberEmails(facts) ? { email: row.email } : {}),
    },
    role: row.role,
    joinedAt: row.joinedAt.toISOString(),
    actions: workspaceMemberActions(facts, { userId: row.userId, role: row.role }),
  };
}

async function detail(db: Executor, workspaceId: string, facts: Facts): Promise<WorkspaceDetail> {
  const row = await findWorkspace(db, workspaceId);
  if (row === null || facts.actorRole === null) throw notFound();
  return workspaceView(row, facts.actorRole, facts);
}

export async function getWorkspace(ctx: ServiceContext, workspaceId: string) {
  const facts = await require(ctx.db, ctx.actor.userId, "workspace.read", { workspaceId });
  return detail(ctx.db, workspaceId, facts);
}

export async function updateWorkspace(
  ctx: ServiceContext,
  workspaceId: string,
  changes: UpdateWorkspaceRequest,
): Promise<WorkspaceDetail> {
  try {
    return await transactionWithEvents(ctx, async (tx, emit) => {
      await lock(tx, workspaceId);
      const facts = await require(tx, ctx.actor.userId, "workspace.update", { workspaceId });
      const before = await findWorkspace(tx, workspaceId);
      if (before === null) throw notFound();
      if (
        changes.slug !== undefined &&
        changes.slug !== before.slug &&
        (await isWorkspaceSlugTaken(tx, before.organizationId, changes.slug))
      ) {
        throw slugTaken();
      }
      await updateWorkspaceRow(tx, workspaceId, changes);
      await recordAudit(tx, {
        organizationId: before.organizationId,
        workspaceId,
        actorId: ctx.actor.userId,
        action: "workspace.updated",
        targetType: "workspace",
        targetId: workspaceId,
        metadata: {
          before: { name: before.name, slug: before.slug },
          after: { name: changes.name ?? before.name, slug: changes.slug ?? before.slug },
        },
      });
      const result = await detail(tx, workspaceId, facts);
      emit({
        scope: "workspace",
        workspaceId,
        t: "workspace.updated",
        d: {
          workspace: {
            id: result.id,
            organizationId: result.organizationId,
            name: result.name,
            slug: result.slug,
            createdAt: result.createdAt,
          },
        },
      });
      return result;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw slugTaken();
    throw error;
  }
}

export function slugTaken(): DomainError {
  return new DomainError("NAME_TAKEN", "This address is already in use.", {
    fields: { slug: "This address is already in use." },
  });
}

export async function deleteWorkspace(ctx: ServiceContext, workspaceId: string): Promise<void> {
  await transactionWithEvents(ctx, async (tx, emit) => {
    await lock(tx, workspaceId);
    const facts = await require(tx, ctx.actor.userId, "workspace.delete", { workspaceId });
    await softDeleteWorkspace(tx, workspaceId);
    emit({ scope: "control", t: "workspace.revoked_all", d: { workspaceId } });
    await recordAudit(tx, {
      organizationId: facts.organizationId,
      workspaceId,
      actorId: ctx.actor.userId,
      action: "workspace.deleted",
      targetType: "workspace",
      targetId: workspaceId,
      metadata: {},
    });
  });
}

/** `org.workspace.claim` (FR-021): an organization owner becomes a workspace owner. */
export async function claimWorkspace(
  ctx: ServiceContext,
  workspaceId: string,
): Promise<WorkspaceDetail> {
  return transactionWithEvents(ctx, async (tx, emit) => {
    await lock(tx, workspaceId);
    const facts = await require(tx, ctx.actor.userId, "org.workspace.claim", { workspaceId });
    const previousRole = await makeWorkspaceOwner(tx, workspaceId, ctx.actor.userId);
    // An owner belongs in the default channel (idempotent if already there).
    await joinDefaultChannel(tx, emit, { workspaceId, userId: ctx.actor.userId, addedBy: null });
    await recordAudit(tx, {
      organizationId: facts.organizationId,
      workspaceId,
      actorId: ctx.actor.userId,
      action: "workspace.claimed",
      targetType: "user",
      targetId: ctx.actor.userId,
      metadata: { previousRole, role: "owner" },
    });
    const after = await require(tx, ctx.actor.userId, "workspace.read", { workspaceId });
    const result = await detail(tx, workspaceId, after);
    if (previousRole === null) {
      await announceJoined(tx, emit, workspaceId, ctx.actor.userId);
      emit({
        scope: "user",
        userId: ctx.actor.userId,
        t: "workspace.joined",
        d: { workspace: result },
      });
    } else {
      // Also sent when they were an owner already: a harmless re-check.
      announceRoleChange(emit, workspaceId, ctx.actor.userId, "owner");
    }
    return result;
  });
}

/** `member.joined` on the workspace topic (no email, no per-viewer actions). */
export async function announceJoined(
  tx: Transaction,
  emit: Emit,
  workspaceId: string,
  userId: string,
): Promise<void> {
  const row = await getWorkspaceMember(tx, workspaceId, userId);
  if (row === null) return;
  emit({
    scope: "workspace",
    workspaceId,
    t: "member.joined",
    d: {
      workspaceId,
      member: {
        user: { id: row.userId, name: row.name, image: row.image },
        role: row.role,
        joinedAt: row.joinedAt.toISOString(),
      },
    },
  });
}

function announceRoleChange(emit: Emit, workspaceId: string, userId: string, role: WorkspaceRole) {
  emit({ scope: "workspace", workspaceId, t: "member.updated", d: { workspaceId, userId, role } });
  emit({ scope: "user", userId, t: "workspace.role_changed", d: { workspaceId, role } });
  emit({ scope: "control", t: "workspace.role_changed", d: { workspaceId, userId } });
}

/** The events for a workspace membership that ended (removal or leave). */
function announceMembershipEnded(
  emit: Emit,
  workspaceId: string,
  userId: string,
  reason: "removed" | "left",
) {
  emit({ scope: "workspace", workspaceId, t: "member.removed", d: { workspaceId, userId } });
  emit({ scope: "user", userId, t: "workspace.access_revoked", d: { workspaceId, reason } });
  emit({ scope: "control", t: "workspace.access_revoked", d: { workspaceId, userId } });
}

export async function leaveWorkspace(ctx: ServiceContext, workspaceId: string): Promise<void> {
  await transactionWithEvents(ctx, async (tx, emit) => {
    // LOCK ORDER: workspace → the leaver's conversations (ascending).
    await lock(tx, workspaceId);
    const facts = await require(tx, ctx.actor.userId, "workspace.leave", { workspaceId });
    await endConversationMemberships(tx, emit, {
      workspaceIds: [workspaceId],
      organizationId: facts.organizationId,
      userId: ctx.actor.userId,
      actorId: ctx.actor.userId,
    });
    await deleteWorkspaceMember(tx, workspaceId, ctx.actor.userId);
    announceMembershipEnded(emit, workspaceId, ctx.actor.userId, "left");
    await recordAudit(tx, {
      organizationId: facts.organizationId,
      workspaceId,
      actorId: ctx.actor.userId,
      action: "workspace.member.left",
      targetType: "user",
      targetId: ctx.actor.userId,
      metadata: { role: facts.actorRole },
    });
  });
}

export async function listMembers(
  ctx: ServiceContext,
  workspaceId: string,
  query: {
    limit: number;
    cursor?: string | undefined;
    role?: WorkspaceRole | undefined;
    query?: string | undefined;
  },
) {
  const facts = await require(ctx.db, ctx.actor.userId, "member.list", { workspaceId });
  const after = decodeCursor(query.cursor);
  if (after === null) throw new DomainError("BAD_REQUEST", "The cursor is not valid.");
  const rows = await listWorkspaceMembers(ctx.db, workspaceId, {
    afterUserId: after,
    limit: query.limit + 1,
    role: query.role,
    namePrefix: query.query,
    // Guests see only people they share a conversation or document with
    // (PERMISSIONS §4.1). Documents arrive in M4; until then, conversations.
    onlyUserIds: seesRestrictedMemberList(facts)
      ? await usersSharingConversationsWith(ctx.db, workspaceId, ctx.actor.userId)
      : undefined,
  });
  const page = pageOf(rows, query.limit, (row) => row.userId);
  return { data: page.items.map((row) => memberView(row, facts)), nextCursor: page.nextCursor };
}

export async function updateMemberRole(
  ctx: ServiceContext,
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
): Promise<WorkspaceMember> {
  return transactionWithEvents(ctx, async (tx, emit) => {
    await lock(tx, workspaceId);
    const facts = await require(tx, ctx.actor.userId, "member.role.update", {
      workspaceId,
      targetUserId: userId,
      newRole: role,
    });
    const previous = facts.target?.role ?? null;
    if (previous !== role) {
      await setWorkspaceMemberRole(tx, workspaceId, userId, role);
      await recordAudit(tx, {
        organizationId: facts.organizationId,
        workspaceId,
        actorId: ctx.actor.userId,
        action: "workspace.member.role_changed",
        targetType: "user",
        targetId: userId,
        metadata: { from: previous, to: role },
      });
      // Promoting a guest adds them to the default channel (PERMISSIONS §5).
      // A demoted member keeps their channels; guests may stay in it.
      if (previous !== null && !joinsDefaultChannel(previous) && joinsDefaultChannel(role)) {
        await joinDefaultChannel(tx, emit, { workspaceId, userId, addedBy: ctx.actor.userId });
      }
      announceRoleChange(emit, workspaceId, userId, role);
    }
    // Recompute the actions with the facts after the change.
    const after = await require(tx, ctx.actor.userId, "member.list", { workspaceId });
    const row = await getWorkspaceMember(tx, workspaceId, userId);
    if (row === null) throw notFound();
    return memberView(row, after);
  });
}

export async function removeMember(
  ctx: ServiceContext,
  workspaceId: string,
  userId: string,
): Promise<void> {
  await transactionWithEvents(ctx, async (tx, emit) => {
    // LOCK ORDER: workspace → the target's conversations (ascending).
    await lock(tx, workspaceId);
    const facts = await require(tx, ctx.actor.userId, "member.remove", {
      workspaceId,
      targetUserId: userId,
    });
    await endConversationMemberships(tx, emit, {
      workspaceIds: [workspaceId],
      organizationId: facts.organizationId,
      userId,
      actorId: ctx.actor.userId,
    });
    await deleteWorkspaceMember(tx, workspaceId, userId);
    announceMembershipEnded(emit, workspaceId, userId, "removed");
    await recordAudit(tx, {
      organizationId: facts.organizationId,
      workspaceId,
      actorId: ctx.actor.userId,
      action: "workspace.member.removed",
      targetType: "user",
      targetId: userId,
      metadata: { role: facts.target?.role ?? null },
    });
  });
}

export async function listWorkspaceAudit(
  ctx: ServiceContext,
  workspaceId: string,
  query: {
    limit: number;
    cursor?: string | undefined;
    action?: string | undefined;
    actorId?: string | undefined;
  },
): Promise<{ data: AuditEntry[]; nextCursor: string | null }> {
  await require(ctx.db, ctx.actor.userId, "audit.read", { workspaceId });
  const before = decodeCursor(query.cursor);
  if (before === null) throw new DomainError("BAD_REQUEST", "The cursor is not valid.");
  const rows = await listAuditEntries(
    ctx.db,
    { workspaceId },
    { beforeId: before, limit: query.limit + 1, action: query.action, actorId: query.actorId },
  );
  const page = pageOf(rows, query.limit, (row) => row.id);
  return { data: page.items.map(auditEntryView), nextCursor: page.nextCursor };
}
