import { and, asc, count, desc, eq, gt, ilike, inArray, isNull, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Executor, Transaction } from "./client.js";
import { users } from "./schema/identity.js";
import {
  auditLog,
  organizationMembers,
  organizations,
  workspaceMembers,
  workspaces,
} from "./schema/tenancy.js";

/**
 * Tenancy repository (SCHEMA.md §4.5–§4.8, §4.20). The only place that
 * queries these tables. Rules:
 *
 * - every query on `workspace_members` and every workspace-scoped audit
 *   query filters by `workspace_id`;
 * - soft-deleted organizations and workspaces are invisible: every read
 *   path requires `deleted_at IS NULL` on the workspace and its organization;
 * - functions take an `Executor`, so callers decide the transaction.
 */

export type OrgRole = "owner" | "member";
export type WorkspaceRole = "owner" | "admin" | "member" | "guest";

const liveOrganization = isNull(organizations.deletedAt);

/** Drops keys whose value is undefined, so an update never writes NULL by accident. */
function definedOnly<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
const liveWorkspace = isNull(workspaces.deletedAt);

// ---- facts for the policy module ---------------------------------------------

export interface OrganizationAccess {
  organizationId: string;
  /** The user's organization role, or null when not a member. */
  orgRole: OrgRole | null;
}

/** `null` when the organization does not exist or is soft-deleted. */
export async function getOrganizationAccess(
  db: Executor,
  organizationId: string,
  userId: string,
): Promise<OrganizationAccess | null> {
  const rows = await db
    .select({ id: organizations.id, role: organizationMembers.role })
    .from(organizations)
    .leftJoin(
      organizationMembers,
      and(
        eq(organizationMembers.organizationId, organizations.id),
        eq(organizationMembers.userId, userId),
      ),
    )
    .where(and(eq(organizations.id, organizationId), liveOrganization))
    .limit(1);
  const row = rows[0];
  return row === undefined ? null : { organizationId: row.id, orgRole: row.role };
}

export interface WorkspaceAccess {
  workspaceId: string;
  organizationId: string;
  /** The user's workspace role, or null when not a member. */
  workspaceRole: WorkspaceRole | null;
  /** The user's role in the owning organization, or null. */
  orgRole: OrgRole | null;
}

/** `null` when the workspace or its organization does not exist or is soft-deleted. */
export async function getWorkspaceAccess(
  db: Executor,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceAccess | null> {
  const rows = await db
    .select({
      workspaceId: workspaces.id,
      organizationId: workspaces.organizationId,
      workspaceRole: workspaceMembers.role,
      orgRole: organizationMembers.role,
    })
    .from(workspaces)
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .leftJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, userId)),
    )
    .leftJoin(
      organizationMembers,
      and(
        eq(organizationMembers.organizationId, workspaces.organizationId),
        eq(organizationMembers.userId, userId),
      ),
    )
    .where(and(eq(workspaces.id, workspaceId), liveWorkspace, liveOrganization))
    .limit(1);
  return rows[0] ?? null;
}

export async function getWorkspaceMemberRole(
  db: Executor,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceRole | null> {
  const rows = await db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .limit(1);
  return rows[0]?.role ?? null;
}

export async function getOrganizationMemberRole(
  db: Executor,
  organizationId: string,
  userId: string,
): Promise<OrgRole | null> {
  const rows = await db
    .select({ role: organizationMembers.role })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId),
      ),
    )
    .limit(1);
  return rows[0]?.role ?? null;
}

/** Uses `workspace_members_owner_idx`. */
export async function countWorkspaceOwners(db: Executor, workspaceId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, "owner")));
  return rows[0]?.n ?? 0;
}

export async function countOrganizationOwners(
  db: Executor,
  organizationId: string,
): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.role, "owner"),
      ),
    );
  return rows[0]?.n ?? 0;
}

// ---- locks -------------------------------------------------------------------

/**
 * Locks a live workspace row for the rest of the transaction (the last-owner
 * invariant, PERMISSIONS §5 rule 5). Returns false if it is missing or deleted.
 *
 * LOCK ORDER (ARCHITECTURE §8.1): row locks are always taken in this order:
 * organization → workspace → conversations in ascending ID. No code path
 * locks a workspace or organization after a conversation. Message sends
 * lock only the conversation row.
 */
export async function lockWorkspace(tx: Transaction, workspaceId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), liveWorkspace))
    .for("update");
  return rows.length === 1;
}

/**
 * Locks a live organization row for the rest of the transaction.
 *
 * LOCK ORDER (ARCHITECTURE §8.1): row locks are always taken in this order:
 * organization → workspace → conversations in ascending ID. No code path
 * locks a workspace or organization after a conversation. Message sends
 * lock only the conversation row.
 */
export async function lockOrganization(tx: Transaction, organizationId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), liveOrganization))
    .for("update");
  return rows.length === 1;
}

/**
 * Serializes one user's organization creation, so the per-creator limit
 * (API §5) holds under concurrent requests. Only organization creation
 * takes it, before any other lock, and it locks no existing organization,
 * workspace or conversation.
 *
 * LOCK ORDER (ARCHITECTURE §8.1): row locks are always taken in this order:
 * organization → workspace → conversations in ascending ID. No code path
 * locks a workspace or organization after a conversation. Message sends
 * lock only the conversation row.
 */
export async function lockUser(tx: Transaction, userId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .for("update");
  return rows.length === 1;
}

/**
 * Locks live workspaces of an organization where the user is a member, in ID
 * order (a stable order avoids deadlocks with other multi-row locks). The
 * caller already holds the organization row.
 *
 * LOCK ORDER (ARCHITECTURE §8.1): row locks are always taken in this order:
 * organization → workspace → conversations in ascending ID. No code path
 * locks a workspace or organization after a conversation. Message sends
 * lock only the conversation row.
 */
export async function lockMemberWorkspacesInOrganization(
  tx: Transaction,
  organizationId: string,
  userId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .innerJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, userId)),
    )
    .where(and(eq(workspaces.organizationId, organizationId), liveWorkspace))
    .orderBy(asc(workspaces.id))
    .for("update", { of: workspaces });
  return rows.map((row) => row.id);
}

// ---- organizations -----------------------------------------------------------

export interface OrganizationRow {
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
}

export async function countOrganizationsCreatedBy(db: Executor, userId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(organizations)
    .where(and(eq(organizations.createdBy, userId), liveOrganization));
  return rows[0]?.n ?? 0;
}

export async function isOrganizationSlugTaken(db: Executor, slug: string): Promise<boolean> {
  const rows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.slug, slug), liveOrganization))
    .limit(1);
  return rows.length === 1;
}

export async function insertOrganization(
  db: Executor,
  values: { id: string; name: string; slug: string; createdBy: string },
): Promise<OrganizationRow> {
  const [row] = await db.insert(organizations).values(values).returning({
    id: organizations.id,
    name: organizations.name,
    slug: organizations.slug,
    createdAt: organizations.createdAt,
  });
  if (row === undefined) throw new Error("organization insert returned no row");
  return row;
}

export async function findOrganization(
  db: Executor,
  organizationId: string,
): Promise<OrganizationRow | null> {
  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      slug: organizations.slug,
      createdAt: organizations.createdAt,
    })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), liveOrganization))
    .limit(1);
  return rows[0] ?? null;
}

export async function updateOrganization(
  db: Executor,
  organizationId: string,
  changes: { name?: string | undefined; slug?: string | undefined },
): Promise<OrganizationRow | null> {
  const rows = await db
    .update(organizations)
    .set({ ...definedOnly(changes), updatedAt: sql`now()` })
    .where(and(eq(organizations.id, organizationId), liveOrganization))
    .returning({
      id: organizations.id,
      name: organizations.name,
      slug: organizations.slug,
      createdAt: organizations.createdAt,
    });
  return rows[0] ?? null;
}

export async function softDeleteOrganization(db: Executor, organizationId: string): Promise<void> {
  await db
    .update(organizations)
    .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(organizations.id, organizationId), liveOrganization));
}

/** The user's live organizations with their role. */
export async function listOrganizationsForUser(
  db: Executor,
  userId: string,
): Promise<(OrganizationRow & { role: OrgRole })[]> {
  return db
    .select({
      id: organizations.id,
      name: organizations.name,
      slug: organizations.slug,
      createdAt: organizations.createdAt,
      role: organizationMembers.role,
    })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
    .where(and(eq(organizationMembers.userId, userId), liveOrganization))
    .orderBy(asc(organizations.name), asc(organizations.id));
}

export async function insertOrganizationMember(
  db: Executor,
  values: { organizationId: string; userId: string; role: OrgRole },
): Promise<void> {
  await db.insert(organizationMembers).values(values);
}

/** Adds the organization membership unless it exists (its role is kept). Returns true if added. */
export async function ensureOrganizationMember(
  db: Executor,
  values: { organizationId: string; userId: string; role: OrgRole },
): Promise<boolean> {
  const rows = await db
    .insert(organizationMembers)
    .values(values)
    .onConflictDoNothing()
    .returning({ userId: organizationMembers.userId });
  return rows.length === 1;
}

export interface OrganizationMemberRow {
  userId: string;
  name: string;
  email: string;
  image: string | null;
  role: OrgRole;
  createdAt: Date;
}

const organizationMemberColumns = {
  userId: organizationMembers.userId,
  name: users.name,
  email: users.email,
  image: users.image,
  role: organizationMembers.role,
  createdAt: organizationMembers.createdAt,
};

/** Keyset page ordered by user ID (UUIDv7, so roughly by sign-up). */
export async function listOrganizationMembers(
  db: Executor,
  organizationId: string,
  page: { afterUserId?: string | undefined; limit: number },
): Promise<OrganizationMemberRow[]> {
  return db
    .select(organizationMemberColumns)
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        page.afterUserId === undefined
          ? undefined
          : gt(organizationMembers.userId, page.afterUserId),
      ),
    )
    .orderBy(asc(organizationMembers.userId))
    .limit(page.limit);
}

export async function getOrganizationMember(
  db: Executor,
  organizationId: string,
  userId: string,
): Promise<OrganizationMemberRow | null> {
  const rows = await db
    .select(organizationMemberColumns)
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function setOrganizationMemberRole(
  db: Executor,
  organizationId: string,
  userId: string,
  role: OrgRole,
): Promise<void> {
  await db
    .update(organizationMembers)
    .set({ role })
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId),
      ),
    );
}

export async function deleteOrganizationMember(
  db: Executor,
  organizationId: string,
  userId: string,
): Promise<void> {
  await db
    .delete(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId),
      ),
    );
}

/**
 * Removes the user from every workspace of the organization (SCHEMA §4.6):
 * one delete per workspace, each filtered by its `workspace_id`. Returns the
 * workspaces and roles removed, for the audit log.
 */
export async function deleteWorkspaceMembershipsInOrganization(
  db: Executor,
  organizationId: string,
  userId: string,
): Promise<{ workspaceId: string; role: WorkspaceRole }[]> {
  const memberships = await db
    .select({ workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(and(eq(workspaces.organizationId, organizationId), eq(workspaceMembers.userId, userId)));
  for (const { workspaceId } of memberships) {
    await deleteWorkspaceMember(db, workspaceId, userId);
  }
  return memberships;
}

// ---- workspaces --------------------------------------------------------------

export interface WorkspaceRow {
  id: string;
  organizationId: string;
  organizationName: string;
  name: string;
  slug: string;
  createdAt: Date;
}

const workspaceColumns = {
  id: workspaces.id,
  organizationId: workspaces.organizationId,
  organizationName: organizations.name,
  name: workspaces.name,
  slug: workspaces.slug,
  createdAt: workspaces.createdAt,
};

export async function isWorkspaceSlugTaken(
  db: Executor,
  organizationId: string,
  slug: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(eq(workspaces.organizationId, organizationId), eq(workspaces.slug, slug), liveWorkspace),
    )
    .limit(1);
  return rows.length === 1;
}

export async function countWorkspacesInOrganization(
  db: Executor,
  organizationId: string,
): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(workspaces)
    .where(and(eq(workspaces.organizationId, organizationId), liveWorkspace));
  return rows[0]?.n ?? 0;
}

export async function insertWorkspace(
  db: Executor,
  values: { id: string; organizationId: string; name: string; slug: string; createdBy: string },
): Promise<void> {
  await db.insert(workspaces).values(values);
}

/** A live workspace of a live organization, or null. */
export async function findWorkspace(
  db: Executor,
  workspaceId: string,
): Promise<WorkspaceRow | null> {
  const rows = await db
    .select(workspaceColumns)
    .from(workspaces)
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .where(and(eq(workspaces.id, workspaceId), liveWorkspace, liveOrganization))
    .limit(1);
  return rows[0] ?? null;
}

export async function updateWorkspace(
  db: Executor,
  workspaceId: string,
  changes: { name?: string | undefined; slug?: string | undefined },
): Promise<void> {
  await db
    .update(workspaces)
    .set({ ...definedOnly(changes), updatedAt: sql`now()` })
    .where(and(eq(workspaces.id, workspaceId), liveWorkspace));
}

export async function softDeleteWorkspace(db: Executor, workspaceId: string): Promise<void> {
  await db
    .update(workspaces)
    .set({ deletedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(workspaces.id, workspaceId), liveWorkspace));
}

/** The user's live workspaces (in live organizations) with their role. */
export async function listWorkspacesForUser(
  db: Executor,
  userId: string,
): Promise<(WorkspaceRow & { role: WorkspaceRole })[]> {
  return db
    .select({ ...workspaceColumns, role: workspaceMembers.role })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .where(and(eq(workspaceMembers.userId, userId), liveWorkspace, liveOrganization))
    .orderBy(asc(organizations.name), asc(workspaces.name), asc(workspaces.id));
}

/**
 * The live workspaces of an organization with the user's role (null where
 * not a member). `memberOnly` restricts the list to the user's workspaces.
 */
export async function listOrganizationWorkspaces(
  db: Executor,
  organizationId: string,
  userId: string,
  options: { memberOnly: boolean },
): Promise<(WorkspaceRow & { role: WorkspaceRole | null })[]> {
  const rows = await db
    .select({ ...workspaceColumns, role: workspaceMembers.role })
    .from(workspaces)
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .leftJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, userId)),
    )
    .where(and(eq(workspaces.organizationId, organizationId), liveWorkspace, liveOrganization))
    .orderBy(asc(workspaces.name), asc(workspaces.id));
  return options.memberOnly ? rows.filter((row) => row.role !== null) : rows;
}

// ---- workspace members ---------------------------------------------------------

export interface WorkspaceMemberRow {
  userId: string;
  name: string;
  email: string;
  image: string | null;
  role: WorkspaceRole;
  joinedAt: Date;
}

const workspaceMemberColumns = {
  userId: workspaceMembers.userId,
  name: users.name,
  email: users.email,
  image: users.image,
  role: workspaceMembers.role,
  joinedAt: workspaceMembers.joinedAt,
};

export async function insertWorkspaceMember(
  db: Executor,
  values: {
    workspaceId: string;
    userId: string;
    role: WorkspaceRole;
    invitedBy?: string;
    invitationId?: string;
  },
): Promise<void> {
  await db.insert(workspaceMembers).values(values);
}

/** Makes the user an owner, adding the membership if needed (claim). Returns the previous role. */
export async function makeWorkspaceOwner(
  db: Executor,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceRole | null> {
  const previous = await getWorkspaceMemberRole(db, workspaceId, userId);
  if (previous === null) {
    await insertWorkspaceMember(db, { workspaceId, userId, role: "owner" });
  } else {
    await setWorkspaceMemberRole(db, workspaceId, userId, "owner");
  }
  return previous;
}

export async function listWorkspaceMembers(
  db: Executor,
  workspaceId: string,
  page: {
    afterUserId?: string | undefined;
    limit: number;
    role?: WorkspaceRole | undefined;
    namePrefix?: string | undefined;
    /** Restricts the list (guests see only people they share something with). */
    onlyUserIds?: string[] | undefined;
  },
): Promise<WorkspaceMemberRow[]> {
  const escaped = page.namePrefix?.replace(/[\\%_]/g, (c) => `\\${c}`);
  return db
    .select(workspaceMemberColumns)
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        page.afterUserId === undefined ? undefined : gt(workspaceMembers.userId, page.afterUserId),
        page.role === undefined ? undefined : eq(workspaceMembers.role, page.role),
        escaped === undefined ? undefined : ilike(users.name, `${escaped}%`),
        page.onlyUserIds === undefined
          ? undefined
          : inArray(workspaceMembers.userId, page.onlyUserIds),
      ),
    )
    .orderBy(asc(workspaceMembers.userId))
    .limit(page.limit);
}

export async function getWorkspaceMember(
  db: Executor,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceMemberRow | null> {
  const rows = await db
    .select(workspaceMemberColumns)
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function setWorkspaceMemberRole(
  db: Executor,
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
): Promise<void> {
  await db
    .update(workspaceMembers)
    .set({ role })
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
}

export async function deleteWorkspaceMember(
  db: Executor,
  workspaceId: string,
  userId: string,
): Promise<void> {
  await db
    .delete(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
}

// ---- audit log -----------------------------------------------------------------

export interface AuditEntryInput {
  id: string;
  organizationId: string | null;
  workspaceId: string | null;
  actorId: string | null;
  action: string;
  targetType: "user" | "workspace" | "organization" | "session" | "invitation" | "conversation";
  targetId: string | null;
  metadata: Record<string, unknown>;
  ip: string | null;
}

export interface AuditEntryRow {
  id: string;
  actorId: string | null;
  /** From `users`, so former members keep their name ("Deleted user" after erasure). */
  actorName: string | null;
  targetName: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

export async function insertAuditEntry(db: Executor, entry: AuditEntryInput): Promise<void> {
  await db.insert(auditLog).values(entry);
}

/**
 * Keyset page, newest first. Workspace scope: entries of that workspace.
 * Organization scope: organization-level entries (no workspace).
 */
export async function listAuditEntries(
  db: Executor,
  scope: { workspaceId: string } | { organizationId: string },
  page: {
    beforeId?: string | undefined;
    limit: number;
    action?: string | undefined;
    actorId?: string | undefined;
  },
): Promise<AuditEntryRow[]> {
  const scopeFilter =
    "workspaceId" in scope
      ? eq(auditLog.workspaceId, scope.workspaceId)
      : and(eq(auditLog.organizationId, scope.organizationId), isNull(auditLog.workspaceId));
  const actor = alias(users, "actor");
  const target = alias(users, "target");
  return db
    .select({
      id: auditLog.id,
      actorId: auditLog.actorId,
      actorName: actor.name,
      targetName: target.name,
      action: auditLog.action,
      targetType: auditLog.targetType,
      targetId: auditLog.targetId,
      metadata: auditLog.metadata,
      createdAt: auditLog.createdAt,
    })
    .from(auditLog)
    .leftJoin(actor, eq(actor.id, auditLog.actorId))
    .leftJoin(target, and(eq(target.id, auditLog.targetId), eq(auditLog.targetType, "user")))
    .where(
      and(
        scopeFilter,
        page.beforeId === undefined ? undefined : lt(auditLog.id, page.beforeId),
        page.action === undefined ? undefined : eq(auditLog.action, page.action),
        page.actorId === undefined ? undefined : eq(auditLog.actorId, page.actorId),
      ),
    )
    .orderBy(desc(auditLog.id))
    .limit(page.limit);
}
