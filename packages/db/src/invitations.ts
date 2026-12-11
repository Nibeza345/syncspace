import { and, count, desc, eq, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Executor } from "./client.js";
import { users } from "./schema/identity.js";
import { invitations, organizations, workspaceMembers, workspaces } from "./schema/tenancy.js";
import type { WorkspaceRole } from "./tenancy.js";

/**
 * Invitations (SCHEMA.md §4.9). The credential is never stored or passed
 * here: callers hash it first and look rows up by `token_hash`. Every
 * workspace-scoped query filters by `workspace_id`.
 */

export type InvitationStatus = "active" | "expired" | "revoked" | "exhausted";

/** Valid now: not revoked, not expired, uses left. */
const usable = and(
  isNull(invitations.revokedAt),
  gt(invitations.expiresAt, sql`now()`),
  lt(invitations.useCount, invitations.maxUses),
);

/** Status derived in SQL, in precedence order: revoked, expired, exhausted, active. */
const statusSql = sql<InvitationStatus>`CASE
  WHEN ${invitations.revokedAt} IS NOT NULL THEN 'revoked'
  WHEN ${invitations.expiresAt} <= now() THEN 'expired'
  WHEN ${invitations.useCount} >= ${invitations.maxUses} THEN 'exhausted'
  ELSE 'active' END`;

const statusFilters: Record<InvitationStatus, ReturnType<typeof and>> = {
  active: usable,
  revoked: sql`${invitations.revokedAt} IS NOT NULL`,
  expired: and(isNull(invitations.revokedAt), lte(invitations.expiresAt, sql`now()`)),
  exhausted: and(
    isNull(invitations.revokedAt),
    gt(invitations.expiresAt, sql`now()`),
    sql`${invitations.useCount} >= ${invitations.maxUses}`,
  ),
};

export interface InvitationRow {
  id: string;
  workspaceId: string;
  role: WorkspaceRole;
  createdBy: string;
  createdByName: string;
  expiresAt: Date;
  maxUses: number;
  useCount: number;
  revokedAt: Date | null;
  createdAt: Date;
  status: InvitationStatus;
}

const invitationColumns = {
  id: invitations.id,
  workspaceId: invitations.workspaceId,
  role: invitations.role,
  createdBy: invitations.createdBy,
  createdByName: users.name,
  expiresAt: invitations.expiresAt,
  maxUses: invitations.maxUses,
  useCount: invitations.useCount,
  revokedAt: invitations.revokedAt,
  createdAt: invitations.createdAt,
  status: statusSql,
};

/** Active (usable) invitations of a workspace, for the limit of API §5. */
export async function countActiveInvitations(db: Executor, workspaceId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(invitations)
    .where(and(eq(invitations.workspaceId, workspaceId), usable));
  return rows[0]?.n ?? 0;
}

export async function insertInvitation(
  db: Executor,
  values: {
    id: string;
    workspaceId: string;
    role: WorkspaceRole;
    tokenHash: Buffer;
    createdBy: string;
    expiresAt: Date;
    maxUses: number;
  },
): Promise<void> {
  await db.insert(invitations).values(values);
}

export async function getInvitation(
  db: Executor,
  workspaceId: string,
  invitationId: string,
): Promise<InvitationRow | null> {
  const rows = await db
    .select(invitationColumns)
    .from(invitations)
    .innerJoin(users, eq(users.id, invitations.createdBy))
    .where(and(eq(invitations.workspaceId, workspaceId), eq(invitations.id, invitationId)))
    .limit(1);
  return rows[0] ?? null;
}

/** Keyset page, newest first, optionally by derived status. */
export async function listInvitations(
  db: Executor,
  workspaceId: string,
  page: { beforeId?: string | undefined; limit: number; status?: InvitationStatus | undefined },
): Promise<InvitationRow[]> {
  return db
    .select(invitationColumns)
    .from(invitations)
    .innerJoin(users, eq(users.id, invitations.createdBy))
    .where(
      and(
        eq(invitations.workspaceId, workspaceId),
        page.beforeId === undefined ? undefined : lt(invitations.id, page.beforeId),
        page.status === undefined ? undefined : statusFilters[page.status],
      ),
    )
    .orderBy(desc(invitations.id))
    .limit(page.limit);
}

/** Sets `revoked_at` once; returns false when it was already revoked or does not exist. */
export async function revokeInvitation(
  db: Executor,
  workspaceId: string,
  invitationId: string,
  revokedBy: string,
): Promise<boolean> {
  const rows = await db
    .update(invitations)
    .set({ revokedAt: sql`now()`, revokedBy })
    .where(
      and(
        eq(invitations.workspaceId, workspaceId),
        eq(invitations.id, invitationId),
        isNull(invitations.revokedAt),
      ),
    )
    .returning({ id: invitations.id });
  return rows.length === 1;
}

export interface UsableInvitation {
  id: string;
  workspaceId: string;
  organizationId: string;
  workspaceName: string;
  organizationName: string;
  role: WorkspaceRole;
  createdBy: string;
}

/**
 * The usable invitation with this credential hash, in a live workspace of a
 * live organization; `null` for every other case (unknown, expired,
 * revoked, exhausted, deleted workspace), so callers cannot tell them apart.
 */
export async function findUsableInvitation(
  db: Executor,
  tokenHash: Buffer,
): Promise<UsableInvitation | null> {
  const rows = await db
    .select({
      id: invitations.id,
      workspaceId: invitations.workspaceId,
      organizationId: workspaces.organizationId,
      workspaceName: workspaces.name,
      organizationName: organizations.name,
      role: invitations.role,
      createdBy: invitations.createdBy,
    })
    .from(invitations)
    .innerJoin(workspaces, eq(workspaces.id, invitations.workspaceId))
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .where(
      and(
        eq(invitations.tokenHash, tokenHash),
        usable,
        isNull(workspaces.deletedAt),
        isNull(organizations.deletedAt),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Consumes one use: the single conditional statement of SCHEMA §4.9, so
 * concurrent accepts can never exceed `max_uses`. `null` when no use is left.
 */
export async function consumeInvitationUse(
  db: Executor,
  tokenHash: Buffer,
): Promise<{ id: string; workspaceId: string; role: WorkspaceRole; createdBy: string } | null> {
  const rows = await db
    .update(invitations)
    .set({ useCount: sql`${invitations.useCount} + 1` })
    .where(and(eq(invitations.tokenHash, tokenHash), usable))
    .returning({
      id: invitations.id,
      workspaceId: invitations.workspaceId,
      role: invitations.role,
      createdBy: invitations.createdBy,
    });
  return rows[0] ?? null;
}

export async function countWorkspaceMembers(db: Executor, workspaceId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspaceId));
  return rows[0]?.n ?? 0;
}

/**
 * Deletes invitations more than `days` past their expiry or revocation
 * (SCHEMA §4.9, §5). Returns the number deleted.
 */
export async function purgeInvitations(db: Executor, days: number): Promise<number> {
  const cutoff = sql`now() - make_interval(days => ${days})`;
  const rows = await db
    .delete(invitations)
    .where(or(lt(invitations.expiresAt, cutoff), lt(invitations.revokedAt, cutoff)))
    .returning({ id: invitations.id });
  return rows.length;
}
