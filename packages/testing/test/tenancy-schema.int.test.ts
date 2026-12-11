import { closePool, createPool, newId, type Pool } from "@syncspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../src/index.js";

/**
 * SCHEMA.md §4.5–§4.8 and §4.20, as migrated (0002_tenancy): every
 * constraint, partial index and foreign-key action exists, and the
 * application role can only append to audit_log (ROADMAP M2 criterion 9).
 */

let database: TestDatabase;
let owner: Pool;
let app: Pool;

async function sqlState(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function newUser(): Promise<string> {
  const id = newId();
  await app.query("INSERT INTO users (id, name, email) VALUES ($1, 'Tenant User', $2)", [
    id,
    `tenant-${id}@example.test`,
  ]);
  return id;
}

async function newOrganization(createdBy: string, slug = `org-${newId().slice(-12)}`) {
  const id = newId();
  await app.query(
    "INSERT INTO organizations (id, name, slug, created_by) VALUES ($1, 'Acme', $2, $3)",
    [id, slug, createdBy],
  );
  return id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  owner = createPool({
    connectionString: database.ownerUrl,
    applicationName: "test-owner",
    max: 2,
  });
  app = createPool({ connectionString: database.appUrl, applicationName: "test-app", max: 5 });
});

afterAll(async () => {
  await closePool(owner);
  await closePool(app);
  await database.drop();
});

describe("tenancy tables (SCHEMA §4.5–§4.8)", () => {
  it("defines the role enums", async () => {
    const { rows } = await owner.query<{ typname: string; labels: string[] }>(
      `SELECT t.typname, array_agg(e.enumlabel ORDER BY e.enumsortorder)::text[] AS labels
         FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
        WHERE t.typname IN ('org_role', 'workspace_role') GROUP BY t.typname ORDER BY t.typname`,
    );
    expect(rows).toEqual([
      { typname: "org_role", labels: ["owner", "member"] },
      { typname: "workspace_role", labels: ["owner", "admin", "member", "guest"] },
    ]);
  });

  it("has the documented check constraints", async () => {
    const { rows } = await owner.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE contype = 'c' AND conrelid::regclass::text IN
          ('organizations', 'workspaces', 'audit_log') ORDER BY conname`,
    );
    expect(rows.map((row) => row.conname)).toEqual([
      "audit_log_action_length",
      "audit_log_target_type",
      "organizations_name_length",
      "organizations_slug_format",
      "organizations_slug_length",
      "workspaces_name_length",
      "workspaces_slug_format",
      "workspaces_slug_length",
    ]);
  });

  it("has the documented indexes, partial where SCHEMA says so", async () => {
    const { rows } = await owner.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename IN ('organizations', 'organization_members', 'workspaces',
                            'workspace_members', 'audit_log')`,
    );
    const def = new Map(rows.map((row) => [row.indexname, row.indexdef]));
    expect(def.get("organizations_slug_key")).toMatch(
      /UNIQUE INDEX .*\(slug\) WHERE \(deleted_at IS NULL\)/,
    );
    expect(def.get("organizations_deleted_at_idx")).toMatch(/WHERE \(deleted_at IS NOT NULL\)/);
    expect(def.get("workspaces_org_slug_key")).toMatch(
      /UNIQUE INDEX .*\(organization_id, slug\) WHERE \(deleted_at IS NULL\)/,
    );
    expect(def.get("workspaces_deleted_at_idx")).toMatch(/WHERE \(deleted_at IS NOT NULL\)/);
    expect(def.get("organization_members_pkey")).toMatch(/\(organization_id, user_id\)/);
    expect(def.get("organization_members_user_idx")).toMatch(/\(user_id\)/);
    expect(def.get("workspace_members_pkey")).toMatch(/\(workspace_id, user_id\)/);
    expect(def.get("workspace_members_user_idx")).toMatch(/\(user_id\)/);
    expect(def.get("workspace_members_owner_idx")).toMatch(
      /\(workspace_id\) WHERE \(role = 'owner'::workspace_role\)/,
    );
    expect(def.get("audit_log_workspace_idx")).toMatch(/\(workspace_id, id DESC\)/);
    expect(def.get("audit_log_org_idx")).toMatch(/\(organization_id, id DESC\)/);
  });

  it("uses the documented on-delete actions", async () => {
    const { rows } = await owner.query<{ table: string; column: string; action: string }>(
      `SELECT c.conrelid::regclass::text AS table, a.attname AS column, c.confdeltype AS action
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND c.conrelid::regclass::text IN
          ('organizations', 'organization_members', 'workspaces', 'workspace_members', 'audit_log')
        ORDER BY 1, 2`,
    );
    // a = no action, r = restrict, c = cascade, n = set null
    expect(rows).toEqual([
      { table: "organization_members", column: "organization_id", action: "c" },
      { table: "organization_members", column: "user_id", action: "c" },
      { table: "organizations", column: "created_by", action: "r" },
      { table: "workspace_members", column: "invitation_id", action: "n" },
      { table: "workspace_members", column: "invited_by", action: "n" },
      { table: "workspace_members", column: "user_id", action: "c" },
      { table: "workspace_members", column: "workspace_id", action: "c" },
      { table: "workspaces", column: "created_by", action: "r" },
      { table: "workspaces", column: "organization_id", action: "c" },
    ]);
  });

  it("enforces slug and name rules", async () => {
    const user = await newUser();
    for (const slug of ["ab", "Upper", "-lead", "trail-", "two--dashes", "a".repeat(41)]) {
      expect(await sqlState(() => newOrganization(user, slug)), slug).toBe("23514");
    }
    expect(await sqlState(() => newOrganization(user, "ok-slug-1"))).toBeUndefined();
  });

  it("frees a slug when its organization is soft-deleted", async () => {
    const user = await newUser();
    const slug = `reuse-${newId().slice(-8)}`;
    const first = await newOrganization(user, slug);
    expect(await sqlState(() => newOrganization(user, slug))).toBe("23505");
    await app.query("UPDATE organizations SET deleted_at = now() WHERE id = $1", [first]);
    expect(await sqlState(() => newOrganization(user, slug))).toBeUndefined();
  });

  it("cascades organization deletion to members and workspaces", async () => {
    const user = await newUser();
    const org = await newOrganization(user);
    const workspace = newId();
    await app.query("INSERT INTO organization_members VALUES ($1, $2, 'owner')", [org, user]);
    await app.query(
      "INSERT INTO workspaces (id, organization_id, name, slug, created_by) VALUES ($1, $2, 'W', 'w-one', $3)",
      [workspace, org, user],
    );
    await app.query(
      "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
      [workspace, user],
    );
    await owner.query("DELETE FROM organizations WHERE id = $1", [org]);
    const left = await owner.query(
      `SELECT (SELECT count(*) FROM organization_members WHERE organization_id = $1)
            + (SELECT count(*) FROM workspaces WHERE organization_id = $1)
            + (SELECT count(*) FROM workspace_members WHERE workspace_id = $2) AS n`,
      [org, workspace],
    );
    expect(Number(left.rows[0]?.n)).toBe(0);
  });
});

describe("invitation tables (SCHEMA §4.9–§4.10)", () => {
  it("has the documented checks, unique keys and index", async () => {
    const checks = await owner.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'invitations'::regclass AND contype IN ('c', 'u') ORDER BY conname`,
    );
    const def = new Map(checks.rows.map((row) => [row.conname, row.def]));
    expect(def.get("invitations_role")).toMatch(
      /role = ANY \(ARRAY\['member'::workspace_role, 'guest'::workspace_role\]\)/,
    );
    expect(def.get("invitations_max_uses")).toMatch(/max_uses >= 1\) AND \(max_uses <= 100/);
    expect(def.get("invitations_use_count")).toMatch(
      /use_count >= 0\) AND \(use_count <= max_uses/,
    );
    expect(def.get("invitations_token_hash_length")).toMatch(/octet_length\(token_hash\) = 32/);
    expect(def.get("invitations_workspace_id_id_key")).toBe("UNIQUE (workspace_id, id)");
    const indexes = await owner.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename IN ('invitations', 'invitation_channels')",
    );
    const index = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    expect(index.get("invitations_token_hash_key")).toMatch(/UNIQUE INDEX .*\(token_hash\)/);
    expect(index.get("invitations_workspace_idx")).toMatch(/\(workspace_id, id DESC\)$/);
    expect(index.get("invitation_channels_pkey")).toMatch(/\(invitation_id, conversation_id\)/);
  });

  it("uses the documented foreign keys and on-delete actions", async () => {
    const { rows } = await owner.query<{ table: string; def: string }>(
      `SELECT conrelid::regclass::text AS table, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE contype = 'f' AND conrelid::regclass::text IN ('invitations', 'invitation_channels')
        ORDER BY 1, 2`,
    );
    expect(rows).toEqual([
      // Added by migration 0004 with the conversations table (SCHEMA §4.10).
      {
        table: "invitation_channels",
        def: "FOREIGN KEY (workspace_id, conversation_id) REFERENCES conversations(workspace_id, id) ON DELETE CASCADE",
      },
      {
        table: "invitation_channels",
        def: "FOREIGN KEY (workspace_id, invitation_id) REFERENCES invitations(workspace_id, id) ON DELETE CASCADE",
      },
      {
        table: "invitations",
        def: "FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT",
      },
      {
        table: "invitations",
        def: "FOREIGN KEY (revoked_by) REFERENCES users(id) ON DELETE SET NULL",
      },
      {
        table: "invitations",
        def: "FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE",
      },
    ]);
  });

  it("rejects admin and owner invitations, out-of-range uses and short hashes", async () => {
    const user = await newUser();
    const org = await newOrganization(user);
    const workspace = newId();
    await app.query(
      "INSERT INTO workspaces (id, organization_id, name, slug, created_by) VALUES ($1, $2, 'W', 'w-inv', $3)",
      [workspace, org, user],
    );
    const insert = (role: string, maxUses: number, useCount: number, hashBytes = 32) =>
      app.query(
        `INSERT INTO invitations (workspace_id, role, token_hash, created_by, expires_at, max_uses, use_count)
         VALUES ($1, $2, $3, $4, now() + interval '1 day', $5, $6)`,
        [
          workspace,
          role,
          Buffer.alloc(hashBytes, Math.floor(Math.random() * 255)),
          user,
          maxUses,
          useCount,
        ],
      );
    expect(await sqlState(() => insert("admin", 1, 0))).toBe("23514");
    expect(await sqlState(() => insert("owner", 1, 0))).toBe("23514");
    expect(await sqlState(() => insert("member", 0, 0))).toBe("23514");
    expect(await sqlState(() => insert("member", 101, 0))).toBe("23514");
    expect(await sqlState(() => insert("member", 2, 3))).toBe("23514");
    expect(await sqlState(() => insert("member", 1, 0, 16))).toBe("23514");
    expect(await sqlState(() => insert("member", 5, 0))).toBeUndefined();
    expect(await sqlState(() => insert("guest", 5, 0))).toBeUndefined();
  });

  it("gives the application role DML on both tables", async () => {
    const { rows } = await owner.query<{ table_name: string; privileges: string[] }>(
      `SELECT table_name, array_agg(privilege_type ORDER BY privilege_type)::text[] AS privileges
         FROM information_schema.role_table_grants
        WHERE grantee = 'syncspace_app' AND table_name IN ('invitations', 'invitation_channels')
        GROUP BY table_name ORDER BY table_name`,
    );
    const dml = ["DELETE", "INSERT", "SELECT", "UPDATE"];
    expect(rows).toEqual([
      { table_name: "invitation_channels", privileges: dml },
      { table_name: "invitations", privileges: dml },
    ]);
  });
});

describe("audit_log is append-only for syncspace_app (SCHEMA §4.20, M2 criterion 9)", () => {
  it("allows INSERT and SELECT", async () => {
    const id = newId();
    await app.query(
      "INSERT INTO audit_log (id, action, target_type, metadata) VALUES ($1, 'test.inserted', 'user', $2)",
      [id, { role: "member" }],
    );
    const { rows } = await app.query("SELECT action, metadata FROM audit_log WHERE id = $1", [id]);
    expect(rows).toEqual([{ action: "test.inserted", metadata: { role: "member" } }]);
  });

  it("denies UPDATE, DELETE and TRUNCATE with SQLSTATE 42501", async () => {
    expect(await sqlState(() => app.query("UPDATE audit_log SET action = 'x'"))).toBe("42501");
    expect(await sqlState(() => app.query("DELETE FROM audit_log"))).toBe("42501");
    expect(await sqlState(() => app.query("TRUNCATE audit_log"))).toBe("42501");
  });

  it("keeps the full DML grant on the other tenancy tables", async () => {
    const { rows } = await owner.query<{ table_name: string; privileges: string[] }>(
      `SELECT table_name, array_agg(privilege_type ORDER BY privilege_type)::text[] AS privileges
         FROM information_schema.role_table_grants
        WHERE grantee = 'syncspace_app' AND table_name IN
          ('audit_log', 'organizations', 'organization_members', 'workspaces', 'workspace_members')
        GROUP BY table_name ORDER BY table_name`,
    );
    const dml = ["DELETE", "INSERT", "SELECT", "UPDATE"];
    expect(rows).toEqual([
      { table_name: "audit_log", privileges: ["INSERT", "SELECT"] },
      { table_name: "organization_members", privileges: dml },
      { table_name: "organizations", privileges: dml },
      { table_name: "workspace_members", privileges: dml },
      { table_name: "workspaces", privileges: dml },
    ]);
  });
});
