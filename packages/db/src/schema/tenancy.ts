/**
 * Tenancy, invitation and audit tables (docs/database/SCHEMA.md §4.5–§4.10,
 * §4.20). `invitation_channels` exists from M2b but stays unused until guest
 * invitations arrive with channels in M3, which also adds its foreign key to
 * `conversations`.
 */
import { sql } from "drizzle-orm";
import {
  check,
  customType,
  foreignKey,
  index,
  integer,
  inet,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./identity.js";

export const orgRole = pgEnum("org_role", ["owner", "member"]);
export const workspaceRole = pgEnum("workspace_role", ["owner", "admin", "member", "guest"]);

const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/** Slug rule shared by organizations and workspaces (SCHEMA §4.5). */
const slugChecks = (table: string, slug: unknown) => [
  check(`${table}_slug_length`, sql`char_length(${slug}) BETWEEN 3 AND 40`),
  check(`${table}_slug_format`, sql`${slug} ~ '^[a-z0-9](-?[a-z0-9])*$'`),
];

export const organizations = pgTable(
  "organizations",
  {
    id: id(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("organizations_slug_key")
      .on(t.slug)
      .where(sql`${t.deletedAt} IS NULL`),
    index("organizations_deleted_at_idx")
      .on(t.deletedAt)
      .where(sql`${t.deletedAt} IS NOT NULL`),
    index("organizations_created_by_idx").on(t.createdBy),
    check("organizations_name_length", sql`char_length(${t.name}) BETWEEN 1 AND 80`),
    ...slugChecks("organizations", t.slug),
  ],
);

export const organizationMembers = pgTable(
  "organization_members",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: orgRole("role").notNull().default("member"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "organization_members_pkey", columns: [t.organizationId, t.userId] }),
    index("organization_members_user_idx").on(t.userId),
  ],
);

export const workspaces = pgTable(
  "workspaces",
  {
    id: id(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("workspaces_org_slug_key")
      .on(t.organizationId, t.slug)
      .where(sql`${t.deletedAt} IS NULL`),
    index("workspaces_deleted_at_idx")
      .on(t.deletedAt)
      .where(sql`${t.deletedAt} IS NOT NULL`),
    check("workspaces_name_length", sql`char_length(${t.name}) BETWEEN 1 AND 80`),
    ...slugChecks("workspaces", t.slug),
  ],
);

/** PostgreSQL `bytea`, read and written as a Node Buffer. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export const invitations = pgTable(
  "invitations",
  {
    id: id(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    role: workspaceRole("role").notNull(),
    /** SHA-256 of the 32-byte credential; the credential itself is never stored. */
    tokenHash: bytea("token_hash").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    maxUses: integer("max_uses").notNull().default(1),
    useCount: integer("use_count").notNull().default(0),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("invitations_token_hash_key").on(t.tokenHash),
    unique("invitations_workspace_id_id_key").on(t.workspaceId, t.id),
    // DESC NULLS FIRST is plain `ORDER BY id DESC`, the keyset order.
    index("invitations_workspace_idx").on(t.workspaceId, t.id.desc().nullsFirst()),
    check("invitations_role", sql`${t.role} IN ('member', 'guest')`),
    check("invitations_max_uses", sql`${t.maxUses} BETWEEN 1 AND 100`),
    check("invitations_use_count", sql`${t.useCount} BETWEEN 0 AND ${t.maxUses}`),
    check("invitations_token_hash_length", sql`octet_length(${t.tokenHash}) = 32`),
  ],
);

export const invitationChannels = pgTable(
  "invitation_channels",
  {
    invitationId: uuid("invitation_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
  },
  (t) => [
    primaryKey({ name: "invitation_channels_pkey", columns: [t.invitationId, t.conversationId] }),
    foreignKey({
      name: "invitation_channels_invitation_fk",
      columns: [t.workspaceId, t.invitationId],
      foreignColumns: [invitations.workspaceId, invitations.id],
    }).onDelete("cascade"),
  ],
);

export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: workspaceRole("role").notNull(),
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    invitationId: uuid("invitation_id").references(() => invitations.id, {
      onDelete: "set null",
    }),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "workspace_members_pkey", columns: [t.workspaceId, t.userId] }),
    index("workspace_members_user_idx").on(t.userId),
    index("workspace_members_owner_idx")
      .on(t.workspaceId)
      .where(sql`${t.role} = 'owner'`),
  ],
);

/**
 * Append-only: no foreign keys, so entries outlive what they describe.
 * `syncspace_app` may only INSERT and SELECT (the migration revokes the rest).
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    organizationId: uuid("organization_id"),
    workspaceId: uuid("workspace_id"),
    actorId: uuid("actor_id"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: uuid("target_id"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    ip: inet("ip"),
    createdAt: createdAt(),
  },
  (t) => [
    // DESC NULLS FIRST is plain `ORDER BY id DESC`, the keyset order.
    index("audit_log_workspace_idx").on(t.workspaceId, t.id.desc().nullsFirst()),
    index("audit_log_org_idx").on(t.organizationId, t.id.desc().nullsFirst()),
    check("audit_log_action_length", sql`char_length(${t.action}) BETWEEN 1 AND 100`),
    check(
      "audit_log_target_type",
      sql`${t.targetType} IN ('user', 'workspace', 'conversation', 'document', 'invitation', 'session', 'organization')`,
    ),
  ],
);
