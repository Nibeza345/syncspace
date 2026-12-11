import { createHash, randomBytes } from "node:crypto";
import { canSelf, checkWorkspace, type WorkspaceFacts } from "@syncspace/authz";
import type {
  CreateInvitationRequest,
  Invitation,
  InvitationPreview,
  InvitationStatus,
  WorkspaceDetail,
} from "@syncspace/contracts";
import {
  consumeInvitationUse,
  countActiveInvitations,
  countWorkspaceMembers,
  ensureOrganizationMember,
  type Executor,
  findUsableInvitation,
  findWorkspace,
  getInvitation,
  getWorkspaceMemberRole,
  insertInvitation,
  insertWorkspaceMember,
  type InvitationRow,
  listInvitations as listInvitationRows,
  lockWorkspace,
  newId,
  purgeInvitations,
  revokeInvitation as revokeInvitationRow,
  type Transaction,
} from "@syncspace/db";
import { type ServiceContext, decodeCursor, pageOf } from "../context.js";
import { DomainError, denial, notFound } from "../errors.js";
import { recordAudit } from "./audit.js";
import { workspaceView } from "./workspaces.js";

/**
 * Invitations (API.md §4.4, THREAT_MODEL §5.3). The credential is 32 random
 * bytes from the CSPRNG, base64url-encoded. Only its SHA-256 is stored, and
 * the plain value leaves the server exactly once, in the create response.
 * Every invalid case answers the same `410 INVITATION_INVALID`.
 */

export const INVITATION_PRODUCT_LIMITS = {
  activePerWorkspace: 50,
  membersPerWorkspace: 500,
  purgeAfterDays: 90,
} as const;

const CREDENTIAL_BYTES = 32;
const CREDENTIAL_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A new credential and the hash that is stored for it. */
export function createCredential(): { credential: string; hash: Buffer } {
  const bytes = randomBytes(CREDENTIAL_BYTES);
  return {
    credential: bytes.toString("base64url"),
    hash: createHash("sha256").update(bytes).digest(),
  };
}

/** The stored hash for a credential, or null when it cannot be one of ours. */
export function hashCredential(credential: string): Buffer | null {
  if (!CREDENTIAL_PATTERN.test(credential)) return null;
  const bytes = Buffer.from(credential, "base64url");
  if (bytes.length !== CREDENTIAL_BYTES) return null;
  return createHash("sha256").update(bytes).digest();
}

/** One message for every invalid credential: never says why. */
export const INVITATION_INVALID_MESSAGE =
  "This invitation link is not valid. Ask the person who invited you for a new one.";

const invalid = () => new DomainError("INVITATION_INVALID", INVITATION_INVALID_MESSAGE);

async function require(
  db: Executor,
  actorId: string,
  permission: string,
  workspaceId: string,
): Promise<WorkspaceFacts & { organizationId: string | null }> {
  const result = await checkWorkspace(db, { userId: actorId }, permission, { workspaceId });
  if (!result.allowed) throw denial(result.reason, "workspace");
  return result.facts;
}

async function lock(tx: Transaction, workspaceId: string): Promise<void> {
  if (!(await lockWorkspace(tx, workspaceId))) throw notFound();
}

function invitationView(row: InvitationRow): Invitation {
  return {
    id: row.id,
    role: row.role,
    channelIds: [],
    status: row.status,
    expiresAt: row.expiresAt.toISOString(),
    maxUses: row.maxUses,
    useCount: row.useCount,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdByName: row.createdByName,
    createdAt: row.createdAt.toISOString(),
  };
}

/** `invitation.create`: owners and admins; at most 50 active per workspace. */
export async function createInvitation(
  ctx: ServiceContext,
  workspaceId: string,
  input: CreateInvitationRequest,
  appOrigin: string,
): Promise<{ invitation: Invitation; url: string }> {
  return ctx.db.transaction(async (tx) => {
    await lock(tx, workspaceId);
    const facts = await require(tx, ctx.actor.userId, "invitation.create", workspaceId);
    if (
      (await countActiveInvitations(tx, workspaceId)) >=
      INVITATION_PRODUCT_LIMITS.activePerWorkspace
    ) {
      throw new DomainError(
        "LIMIT_REACHED",
        "This workspace has the maximum number of active invitations. Revoke one first.",
        {
          limit: "activeInvitationsPerWorkspace",
          max: INVITATION_PRODUCT_LIMITS.activePerWorkspace,
        },
      );
    }
    const { credential, hash } = createCredential();
    const id = newId();
    const expiresAt = new Date(Date.now() + input.expiresInHours * 3_600_000);
    await insertInvitation(tx, {
      id,
      workspaceId,
      role: input.role,
      tokenHash: hash,
      createdBy: ctx.actor.userId,
      expiresAt,
      maxUses: input.maxUses,
    });
    // No credential and no hash in the audit entry.
    await recordAudit(tx, {
      organizationId: facts.organizationId,
      workspaceId,
      actorId: ctx.actor.userId,
      action: "invitation.created",
      targetType: "invitation",
      targetId: id,
      metadata: { role: input.role, maxUses: input.maxUses, expiresAt: expiresAt.toISOString() },
    });
    const row = await getInvitation(tx, workspaceId, id);
    if (row === null) throw new Error("invitation insert not visible");
    return {
      invitation: invitationView(row),
      url: `${appOrigin.replace(/\/$/, "")}/invite#${credential}`,
    };
  });
}

export async function listInvitations(
  ctx: ServiceContext,
  workspaceId: string,
  query: { limit: number; cursor?: string | undefined; status?: InvitationStatus | undefined },
): Promise<{ data: Invitation[]; nextCursor: string | null }> {
  await require(ctx.db, ctx.actor.userId, "invitation.list", workspaceId);
  const before = decodeCursor(query.cursor);
  if (before === null) throw new DomainError("BAD_REQUEST", "The cursor is not valid.");
  const rows = await listInvitationRows(ctx.db, workspaceId, {
    beforeId: before,
    limit: query.limit + 1,
    status: query.status,
  });
  const page = pageOf(rows, query.limit, (row) => row.id);
  return { data: page.items.map(invitationView), nextCursor: page.nextCursor };
}

/**
 * `invitation.revoke`: sets `revoked_at` and `revoked_by` once (idempotent).
 * People who already joined keep their membership.
 */
export async function revokeInvitation(
  ctx: ServiceContext,
  workspaceId: string,
  invitationId: string,
): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await lock(tx, workspaceId);
    const facts = await require(tx, ctx.actor.userId, "invitation.revoke", workspaceId);
    if ((await getInvitation(tx, workspaceId, invitationId)) === null) throw notFound();
    if (await revokeInvitationRow(tx, workspaceId, invitationId, ctx.actor.userId)) {
      await recordAudit(tx, {
        organizationId: facts.organizationId,
        workspaceId,
        actorId: ctx.actor.userId,
        action: "invitation.revoked",
        targetType: "invitation",
        targetId: invitationId,
        metadata: {},
      });
    }
  });
}

function requireSignedIn(ctx: ServiceContext, permission: string): void {
  const decision = canSelf(ctx.actor, permission, { ownerId: ctx.actor.userId });
  if (!decision.allowed) throw denial(decision.reason, "workspace");
}

/** `invitation.preview`: what joining means. Consumes no use. */
export async function previewInvitation(
  ctx: ServiceContext,
  credential: string,
): Promise<InvitationPreview> {
  requireSignedIn(ctx, "invitation.preview");
  const hash = hashCredential(credential);
  if (hash === null) throw invalid();
  const invitation = await findUsableInvitation(ctx.db, hash);
  if (invitation === null) throw invalid();
  const existing = await getWorkspaceMemberRole(ctx.db, invitation.workspaceId, ctx.actor.userId);
  return {
    workspace: { id: invitation.workspaceId, name: invitation.workspaceName },
    organization: { name: invitation.organizationName },
    role: invitation.role,
    alreadyMember: existing !== null,
  };
}

/**
 * `invitation.accept`, in one transaction (PROJECT_STATUS records the
 * order): resolve by hash → lock the workspace row → already a member? →
 * member cap? → consume one use with the conditional UPDATE → organization
 * membership if missing → workspace membership → two audit entries.
 * A refusal at any step rolls back, so no use is consumed.
 */
export async function acceptInvitation(
  ctx: ServiceContext,
  credential: string,
): Promise<WorkspaceDetail> {
  requireSignedIn(ctx, "invitation.accept");
  const hash = hashCredential(credential);
  if (hash === null) throw invalid();
  const userId = ctx.actor.userId;
  return ctx.db.transaction(async (tx) => {
    const invitation = await findUsableInvitation(tx, hash);
    if (invitation === null) throw invalid();
    if (!(await lockWorkspace(tx, invitation.workspaceId))) throw invalid();
    if ((await getWorkspaceMemberRole(tx, invitation.workspaceId, userId)) !== null) {
      throw new DomainError("ALREADY_MEMBER", "You are already a member of this workspace.", {
        workspaceId: invitation.workspaceId,
      });
    }
    if (
      (await countWorkspaceMembers(tx, invitation.workspaceId)) >=
      INVITATION_PRODUCT_LIMITS.membersPerWorkspace
    ) {
      throw new DomainError("LIMIT_REACHED", "This workspace is full.", {
        limit: "membersPerWorkspace",
        max: INVITATION_PRODUCT_LIMITS.membersPerWorkspace,
      });
    }
    const consumed = await consumeInvitationUse(tx, hash);
    if (consumed === null) throw invalid();
    await ensureOrganizationMember(tx, {
      organizationId: invitation.organizationId,
      userId,
      role: "member",
    });
    await insertWorkspaceMember(tx, {
      workspaceId: consumed.workspaceId,
      userId,
      role: consumed.role,
      invitedBy: consumed.createdBy,
      invitationId: consumed.id,
    });
    await recordAudit(tx, {
      organizationId: invitation.organizationId,
      workspaceId: consumed.workspaceId,
      actorId: userId,
      action: "invitation.accepted",
      targetType: "invitation",
      targetId: consumed.id,
      metadata: {},
    });
    await recordAudit(tx, {
      organizationId: invitation.organizationId,
      workspaceId: consumed.workspaceId,
      actorId: userId,
      action: "workspace.member.joined",
      targetType: "user",
      targetId: userId,
      metadata: { role: consumed.role, invitationId: consumed.id, invitedBy: consumed.createdBy },
    });
    const facts = await require(tx, userId, "workspace.read", consumed.workspaceId);
    const row = await findWorkspace(tx, consumed.workspaceId);
    if (row === null || facts.actorRole === null) throw invalid();
    return workspaceView(row, facts.actorRole, facts);
  });
}

/** The `invitations.purge` job: rows more than 90 days past expiry or revocation. */
export async function purgeOldInvitations(db: Executor): Promise<number> {
  return purgeInvitations(db, INVITATION_PRODUCT_LIMITS.purgeAfterDays);
}
