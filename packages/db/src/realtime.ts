import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Executor } from "./client.js";
import { sessions } from "./schema/identity.js";
import { conversationMembers, conversations } from "./schema/messaging.js";
import {
  organizationMembers,
  organizations,
  workspaceMembers,
  workspaces,
} from "./schema/tenancy.js";
import type { ConversationKind, ConversationVisibility } from "./messaging.js";
import type { OrgRole, WorkspaceRole } from "./tenancy.js";

/**
 * Reads for the realtime gateway (REALTIME_PROTOCOL.md §9, §16). Read-only:
 * the gateway never writes to PostgreSQL.
 *
 * Each function is ONE statement whatever the number of IDs, so that a
 * subscribe frame and the 60 s revalidation sweep cost a constant number of
 * statements per connection (ROADMAP M3 criterion 18).
 *
 * Tenant rule: like `resolveConversationWorkspace`, `getConversationAccessMany`
 * starts from conversation primary keys, because a topic names only the
 * conversation. The workspace is taken from the row itself and both
 * membership joins are keyed by that `workspace_id`; soft-deleted
 * conversations, workspaces and organizations return no row.
 */

/** The owner and expiry of a session, or `null` when it no longer exists. */
export async function getSessionState(
  db: Executor,
  sessionId: string,
): Promise<{ userId: string; expiresAt: Date } | null> {
  const rows = await db
    .select({ userId: sessions.userId, expiresAt: sessions.expiresAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return rows[0] ?? null;
}

/** IDs of every session of a user. Used to learn which ones a change ended. */
export async function listSessionIdsOfUser(db: Executor, userId: string): Promise<string[]> {
  const rows = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.userId, userId));
  return rows.map((row) => row.id);
}

export interface WorkspaceAccessRow {
  workspaceId: string;
  organizationId: string;
  workspaceRole: WorkspaceRole | null;
  orgRole: OrgRole | null;
}

/**
 * `getWorkspaceAccess` for many workspaces in one statement. A workspace
 * that does not exist, or is soft-deleted (or its organization is), has no
 * entry.
 */
export async function getWorkspaceAccessMany(
  db: Executor,
  userId: string,
  workspaceIds: readonly string[],
): Promise<Map<string, WorkspaceAccessRow>> {
  if (workspaceIds.length === 0) return new Map();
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
    .where(
      and(
        inArray(workspaces.id, [...workspaceIds]),
        isNull(workspaces.deletedAt),
        isNull(organizations.deletedAt),
      ),
    );
  return new Map(rows.map((row) => [row.workspaceId, row]));
}

export interface ConversationAccessRow {
  conversationId: string;
  workspaceId: string;
  kind: ConversationKind;
  visibility: ConversationVisibility;
  isDefault: boolean;
  archived: boolean;
  createdBy: string;
  /** The conversation's head (ADR 0009). */
  lastSequence: number;
  /** The user's role in the conversation's workspace, or null. */
  workspaceRole: WorkspaceRole | null;
  /** The user has a `conversation_members` row. */
  isMember: boolean;
}

/**
 * Policy facts and the head of many conversations for one user, in one
 * statement. A conversation that does not exist or is soft-deleted (or
 * whose workspace or organization is) has no entry.
 */
export async function getConversationAccessMany(
  db: Executor,
  userId: string,
  conversationIds: readonly string[],
): Promise<Map<string, ConversationAccessRow>> {
  if (conversationIds.length === 0) return new Map();
  const rows = await db
    .select({
      conversationId: conversations.id,
      workspaceId: conversations.workspaceId,
      kind: conversations.kind,
      visibility: conversations.visibility,
      isDefault: conversations.isDefault,
      archivedAt: conversations.archivedAt,
      createdBy: conversations.createdBy,
      lastSequence: conversations.lastSequence,
      workspaceRole: workspaceMembers.role,
      memberUserId: conversationMembers.userId,
    })
    .from(conversations)
    .innerJoin(workspaces, eq(workspaces.id, conversations.workspaceId))
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .leftJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, conversations.workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
    )
    .leftJoin(
      conversationMembers,
      and(
        eq(conversationMembers.workspaceId, conversations.workspaceId),
        eq(conversationMembers.conversationId, conversations.id),
        eq(conversationMembers.userId, userId),
      ),
    )
    .where(
      and(
        inArray(conversations.id, [...conversationIds]),
        isNull(conversations.deletedAt),
        isNull(workspaces.deletedAt),
        isNull(organizations.deletedAt),
      ),
    );
  return new Map(
    rows.map((row) => [
      row.conversationId,
      {
        conversationId: row.conversationId,
        workspaceId: row.workspaceId,
        kind: row.kind,
        visibility: row.visibility,
        isDefault: row.isDefault,
        archived: row.archivedAt !== null,
        createdBy: row.createdBy,
        lastSequence: Number(row.lastSequence),
        workspaceRole: row.workspaceRole,
        isMember: row.memberUserId !== null,
      },
    ]),
  );
}
