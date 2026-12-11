import {
  canSelf,
  checkOrganization,
  checkWorkspace,
  type OrganizationFacts,
  organizationMemberActions,
  organizationPermissionsOf,
  type OrgRole,
  seesAllOrganizationWorkspaces,
} from "@syncspace/authz";
import {
  type AuditEntry,
  type CreateOrganizationRequest,
  type CreateWorkspaceRequest,
  type OrganizationDetail,
  type OrganizationMember,
  type OrganizationWorkspace,
  slugSchema,
  type UpdateOrganizationRequest,
  type WorkspaceDetail,
} from "@syncspace/contracts";
import {
  countOrganizationsCreatedBy,
  countWorkspacesInOrganization,
  deleteOrganizationMember,
  deleteWorkspaceMembershipsInOrganization,
  type Executor,
  findOrganization,
  findWorkspace,
  getOrganizationMember,
  insertOrganization,
  insertOrganizationMember,
  insertWorkspace,
  insertWorkspaceMember,
  isOrganizationSlugTaken,
  isWorkspaceSlugTaken,
  listAuditEntries,
  listOrganizationMembers,
  listOrganizationWorkspaces,
  listOrganizationsForUser,
  listWorkspacesForUser,
  lockMemberWorkspacesInOrganization,
  lockOrganization,
  lockUser,
  newId,
  type OrganizationMemberRow,
  type OrganizationRow,
  setOrganizationMemberRole,
  softDeleteOrganization,
  type Transaction,
  updateOrganization as updateOrganizationRow,
} from "@syncspace/db";
import { type ServiceContext, decodeCursor, pageOf } from "../context.js";
import { DomainError, denial, isUniqueViolation, notFound } from "../errors.js";
import { transactionWithEvents } from "../events.js";
import {
  createDefaultChannel,
  endConversationMemberships,
  joinDefaultChannel,
} from "../messaging/membership.js";
import { auditEntryView, recordAudit } from "./audit.js";
import { slugTaken, workspaceView } from "./workspaces.js";

/** Product limits (API.md §5). */
export const LIMITS = { organizationsPerCreator: 10, workspacesPerOrganization: 50 } as const;

async function require(
  db: Executor,
  actorId: string,
  permission: string,
  resource: { organizationId: string; targetUserId?: string; newRole?: OrgRole },
): Promise<OrganizationFacts> {
  const result = await checkOrganization(db, { userId: actorId }, permission, resource);
  if (!result.allowed) throw denial(result.reason, "organization");
  return result.facts;
}

async function lock(tx: Transaction, organizationId: string): Promise<void> {
  if (!(await lockOrganization(tx, organizationId))) throw notFound();
}

function organizationView(
  row: OrganizationRow,
  role: OrgRole,
  facts: OrganizationFacts,
): OrganizationDetail {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    role,
    createdAt: row.createdAt.toISOString(),
    permissions: organizationPermissionsOf(facts),
  };
}

function memberView(row: OrganizationMemberRow, facts: OrganizationFacts): OrganizationMember {
  return {
    user: { id: row.userId, name: row.name, image: row.image, email: row.email },
    role: row.role,
    createdAt: row.createdAt.toISOString(),
    actions: organizationMemberActions(facts, { userId: row.userId, role: row.role }),
  };
}

async function organizationDetail(db: Executor, organizationId: string, actorId: string) {
  const facts = await require(db, actorId, "org.read", { organizationId });
  const row = await findOrganization(db, organizationId);
  if (row === null || facts.actorRole === null) throw notFound();
  return organizationView(row, facts.actorRole, facts);
}

async function workspaceDetail(db: Executor, workspaceId: string, actorId: string) {
  const result = await checkWorkspace(db, { userId: actorId }, "workspace.read", { workspaceId });
  const row = await findWorkspace(db, workspaceId);
  if (!result.allowed || row === null || result.facts.actorRole === null) throw notFound();
  return workspaceView(row, result.facts.actorRole, result.facts);
}

/** A workspace slug from its name, or `general` when the name has none to offer. */
export function slugFromName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slugSchema.safeParse(slug).success ? slug : "general";
}

// ---- account bootstrap -----------------------------------------------------------

/**
 * `POST /organizations` (`org.create`): the organization, its creator as
 * owner, and a first workspace owned by the creator, in one transaction.
 */
export async function createOrganization(
  ctx: ServiceContext,
  input: CreateOrganizationRequest,
): Promise<{ organization: OrganizationDetail; workspace: WorkspaceDetail }> {
  const userId = ctx.actor.userId;
  const decision = canSelf(ctx.actor, "org.create", { ownerId: userId });
  if (!decision.allowed) throw denial(decision.reason, "organization");
  try {
    return await transactionWithEvents(ctx, async (tx, emit) => {
      // Serializes this user's creations so the per-creator limit holds.
      await lockUser(tx, userId);
      if ((await countOrganizationsCreatedBy(tx, userId)) >= LIMITS.organizationsPerCreator) {
        throw new DomainError(
          "LIMIT_REACHED",
          "You have created the maximum number of organizations.",
          {
            limit: "organizationsPerCreator",
            max: LIMITS.organizationsPerCreator,
          },
        );
      }
      if (await isOrganizationSlugTaken(tx, input.slug)) throw slugTaken();
      const organizationId = newId();
      const workspaceId = newId();
      await insertOrganization(tx, {
        id: organizationId,
        name: input.name,
        slug: input.slug,
        createdBy: userId,
      });
      await insertOrganizationMember(tx, { organizationId, userId, role: "owner" });
      await insertWorkspace(tx, {
        id: workspaceId,
        organizationId,
        name: input.workspaceName,
        slug: slugFromName(input.workspaceName),
        createdBy: userId,
      });
      await insertWorkspaceMember(tx, { workspaceId, userId, role: "owner" });
      // The default channel (API §4.2); the creator joins it.
      await createDefaultChannel(tx, workspaceId, userId);
      await joinDefaultChannel(tx, emit, { workspaceId, userId, addedBy: null });
      await recordAudit(tx, {
        organizationId,
        workspaceId: null,
        actorId: userId,
        action: "organization.created",
        targetType: "organization",
        targetId: organizationId,
        metadata: {},
      });
      await recordAudit(tx, {
        organizationId,
        workspaceId,
        actorId: userId,
        action: "workspace.created",
        targetType: "workspace",
        targetId: workspaceId,
        metadata: {},
      });
      return {
        organization: await organizationDetail(tx, organizationId, userId),
        workspace: await workspaceDetail(tx, workspaceId, userId),
      };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw slugTaken();
    throw error;
  }
}

/** Whether an organization slug can be used now (onboarding feedback). */
export async function organizationSlugAvailability(ctx: ServiceContext, slug: string) {
  const decision = canSelf(ctx.actor, "org.create", { ownerId: ctx.actor.userId });
  if (!decision.allowed) throw denial(decision.reason, "organization");
  const parsed = slugSchema.safeParse(slug);
  if (!parsed.success) {
    return { slug, available: false, reason: parsed.error.issues[0]?.message ?? "Not valid." };
  }
  const taken = await isOrganizationSlugTaken(ctx.db, parsed.data);
  return taken
    ? { slug: parsed.data, available: false, reason: "This address is already in use." }
    : { slug: parsed.data, available: true };
}

/** For `GET /me`: the caller's live organizations and workspaces. */
export async function listMyTenancy(ctx: ServiceContext) {
  // One after the other: a request holds one pool connection at a time.
  const organizations = await listOrganizationsForUser(ctx.db, ctx.actor.userId);
  const workspaces = await listWorkspacesForUser(ctx.db, ctx.actor.userId);
  return {
    organizations: organizations.map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      role: row.role,
      createdAt: row.createdAt.toISOString(),
    })),
    workspaces: workspaces.map((row) => ({
      id: row.id,
      organizationId: row.organizationId,
      name: row.name,
      slug: row.slug,
      role: row.role,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

// ---- organizations ---------------------------------------------------------------

export async function getOrganization(ctx: ServiceContext, organizationId: string) {
  return organizationDetail(ctx.db, organizationId, ctx.actor.userId);
}

export async function updateOrganization(
  ctx: ServiceContext,
  organizationId: string,
  changes: UpdateOrganizationRequest,
): Promise<OrganizationDetail> {
  try {
    return await ctx.db.transaction(async (tx) => {
      await lock(tx, organizationId);
      await require(tx, ctx.actor.userId, "org.update", { organizationId });
      const before = await findOrganization(tx, organizationId);
      if (before === null) throw notFound();
      if (
        changes.slug !== undefined &&
        changes.slug !== before.slug &&
        (await isOrganizationSlugTaken(tx, changes.slug))
      ) {
        throw slugTaken();
      }
      await updateOrganizationRow(tx, organizationId, changes);
      await recordAudit(tx, {
        organizationId,
        workspaceId: null,
        actorId: ctx.actor.userId,
        action: "organization.updated",
        targetType: "organization",
        targetId: organizationId,
        metadata: {
          before: { name: before.name, slug: before.slug },
          after: { name: changes.name ?? before.name, slug: changes.slug ?? before.slug },
        },
      });
      return organizationDetail(tx, organizationId, ctx.actor.userId);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw slugTaken();
    throw error;
  }
}

export async function deleteOrganization(ctx: ServiceContext, organizationId: string) {
  await transactionWithEvents(ctx, async (tx, emit) => {
    await lock(tx, organizationId);
    await require(tx, ctx.actor.userId, "org.delete", { organizationId });
    const live = await listOrganizationWorkspaces(tx, organizationId, ctx.actor.userId, {
      memberOnly: false,
    });
    await softDeleteOrganization(tx, organizationId);
    // Every live connection to its workspaces is revoked (REALTIME_PROTOCOL §9).
    for (const workspace of live) {
      emit({ scope: "control", t: "workspace.revoked_all", d: { workspaceId: workspace.id } });
    }
    await recordAudit(tx, {
      organizationId,
      workspaceId: null,
      actorId: ctx.actor.userId,
      action: "organization.deleted",
      targetType: "organization",
      targetId: organizationId,
      metadata: {},
    });
  });
}

export async function listOrganizationMembersPage(
  ctx: ServiceContext,
  organizationId: string,
  query: { limit: number; cursor?: string | undefined },
) {
  const facts = await require(ctx.db, ctx.actor.userId, "org.member.list", { organizationId });
  const after = decodeCursor(query.cursor);
  if (after === null) throw new DomainError("BAD_REQUEST", "The cursor is not valid.");
  const rows = await listOrganizationMembers(ctx.db, organizationId, {
    afterUserId: after,
    limit: query.limit + 1,
  });
  const page = pageOf(rows, query.limit, (row) => row.userId);
  return { data: page.items.map((row) => memberView(row, facts)), nextCursor: page.nextCursor };
}

export async function updateOrganizationMemberRole(
  ctx: ServiceContext,
  organizationId: string,
  userId: string,
  role: OrgRole,
): Promise<OrganizationMember> {
  return ctx.db.transaction(async (tx) => {
    await lock(tx, organizationId);
    const facts = await require(tx, ctx.actor.userId, "org.member.update", {
      organizationId,
      targetUserId: userId,
      newRole: role,
    });
    const previous = facts.target?.role ?? null;
    if (previous !== role) {
      await setOrganizationMemberRole(tx, organizationId, userId, role);
      await recordAudit(tx, {
        organizationId,
        workspaceId: null,
        actorId: ctx.actor.userId,
        action: "organization.member.role_changed",
        targetType: "user",
        targetId: userId,
        metadata: { from: previous, to: role },
      });
    }
    const row = await getOrganizationMember(tx, organizationId, userId);
    if (row === null) throw notFound();
    const after = await require(tx, ctx.actor.userId, "org.read", { organizationId });
    return memberView(row, after);
  });
}

/**
 * Removes an organization member and, in the same transaction, every
 * workspace membership they hold in the organization (SCHEMA §4.6). A
 * workspace whose only owner they are would be left without an owner, so
 * the removal is refused with LAST_OWNER (claim the workspace first).
 */
export async function removeOrganizationMember(
  ctx: ServiceContext,
  organizationId: string,
  userId: string,
): Promise<void> {
  await transactionWithEvents(ctx, async (tx, emit) => {
    // LOCK ORDER: organization → its workspaces (ascending) → conversations (ascending).
    await lock(tx, organizationId);
    const facts = await require(tx, ctx.actor.userId, "org.member.remove", {
      organizationId,
      targetUserId: userId,
    });
    const workspaceIds = await lockMemberWorkspacesInOrganization(tx, organizationId, userId);
    for (const workspaceId of workspaceIds) {
      const check = await checkWorkspace(tx, { userId }, "workspace.leave", { workspaceId });
      if (!check.allowed && check.reason === "last_owner") {
        throw new DomainError(
          "LAST_OWNER",
          "This person is the only owner of a workspace. Make someone else its owner first.",
          { workspaceId },
        );
      }
    }
    await endConversationMemberships(tx, emit, {
      workspaceIds,
      organizationId,
      userId,
      actorId: ctx.actor.userId,
    });
    const removed = await deleteWorkspaceMembershipsInOrganization(tx, organizationId, userId);
    for (const membership of removed) {
      emit({
        scope: "workspace",
        workspaceId: membership.workspaceId,
        t: "member.removed",
        d: { workspaceId: membership.workspaceId, userId },
      });
      emit({
        scope: "user",
        userId,
        t: "workspace.access_revoked",
        d: { workspaceId: membership.workspaceId, reason: "removed" },
      });
      emit({
        scope: "control",
        t: "workspace.access_revoked",
        d: { workspaceId: membership.workspaceId, userId },
      });
      await recordAudit(tx, {
        organizationId,
        workspaceId: membership.workspaceId,
        actorId: ctx.actor.userId,
        action: "workspace.member.removed",
        targetType: "user",
        targetId: userId,
        metadata: { role: membership.role, reason: "organization.member.removed" },
      });
    }
    await deleteOrganizationMember(tx, organizationId, userId);
    await recordAudit(tx, {
      organizationId,
      workspaceId: null,
      actorId: ctx.actor.userId,
      action: "organization.member.removed",
      targetType: "user",
      targetId: userId,
      metadata: { role: facts.target?.role ?? null, workspaces: removed.length },
    });
  });
}

export async function listOrganizationWorkspacesFor(
  ctx: ServiceContext,
  organizationId: string,
): Promise<OrganizationWorkspace[]> {
  const facts = await require(ctx.db, ctx.actor.userId, "org.workspace.list", { organizationId });
  const rows = await listOrganizationWorkspaces(ctx.db, organizationId, ctx.actor.userId, {
    memberOnly: !seesAllOrganizationWorkspaces(facts),
  });
  return rows.map((row) => ({
    id: row.id,
    organizationId: row.organizationId,
    name: row.name,
    slug: row.slug,
    role: row.role,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function createWorkspaceIn(
  ctx: ServiceContext,
  organizationId: string,
  input: CreateWorkspaceRequest,
): Promise<WorkspaceDetail> {
  try {
    return await transactionWithEvents(ctx, async (tx, emit) => {
      await lock(tx, organizationId);
      await require(tx, ctx.actor.userId, "org.workspace.create", { organizationId });
      if (
        (await countWorkspacesInOrganization(tx, organizationId)) >=
        LIMITS.workspacesPerOrganization
      ) {
        throw new DomainError(
          "LIMIT_REACHED",
          "This organization has the maximum number of workspaces.",
          {
            limit: "workspacesPerOrganization",
            max: LIMITS.workspacesPerOrganization,
          },
        );
      }
      if (await isWorkspaceSlugTaken(tx, organizationId, input.slug)) throw slugTaken();
      const workspaceId = newId();
      await insertWorkspace(tx, {
        id: workspaceId,
        organizationId,
        name: input.name,
        slug: input.slug,
        createdBy: ctx.actor.userId,
      });
      await insertWorkspaceMember(tx, { workspaceId, userId: ctx.actor.userId, role: "owner" });
      await createDefaultChannel(tx, workspaceId, ctx.actor.userId);
      await joinDefaultChannel(tx, emit, {
        workspaceId,
        userId: ctx.actor.userId,
        addedBy: null,
      });
      await recordAudit(tx, {
        organizationId,
        workspaceId,
        actorId: ctx.actor.userId,
        action: "workspace.created",
        targetType: "workspace",
        targetId: workspaceId,
        metadata: {},
      });
      return workspaceDetail(tx, workspaceId, ctx.actor.userId);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw slugTaken();
    throw error;
  }
}

export async function listOrganizationAudit(
  ctx: ServiceContext,
  organizationId: string,
  query: { limit: number; cursor?: string | undefined },
): Promise<{ data: AuditEntry[]; nextCursor: string | null }> {
  await require(ctx.db, ctx.actor.userId, "org.audit.read", { organizationId });
  const before = decodeCursor(query.cursor);
  if (before === null) throw new DomainError("BAD_REQUEST", "The cursor is not valid.");
  const rows = await listAuditEntries(
    ctx.db,
    { organizationId },
    { beforeId: before, limit: query.limit + 1 },
  );
  const page = pageOf(rows, query.limit, (row) => row.id);
  return { data: page.items.map(auditEntryView), nextCursor: page.nextCursor };
}
