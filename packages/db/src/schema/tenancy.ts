/**
 * Tenancy and audit tables (docs/database/SCHEMA.md §4.5–§4.8, §4.20).
 *
 * `workspace_members.invitation_id` arrives with `invitations` in M2b, where
 * its foreign key can be declared; until then the column does not exist.
 */
import { sql } from "drizzle-orm";
import {
  check,
  index,
  inet,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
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
