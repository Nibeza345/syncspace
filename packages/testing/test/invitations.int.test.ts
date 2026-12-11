import {
  acceptInvitation,
  createInvitation,
  createOrganization,
  deleteWorkspace,
  DomainError,
  hashCredential,
  INVITATION_INVALID_MESSAGE,
  listInvitations,
  previewInvitation,
  removeMember,
  revokeInvitation,
  type ServiceContext,
} from "@syncspace/core";
import {
  closePool,
  createDatabase,
  createPool,
  type Database,
  newId,
  type Pool,
} from "@syncspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../src/index.js";

/**
 * Invitations against a real, migrated PostgreSQL (API.md §4.4, SCHEMA §4.9,
 * THREAT_MODEL §5.3). ROADMAP M2 criteria 5, 6, 8 and the invitation parts
 * of 9.
 */

const ORIGIN = "http://app.example.test";
let database: TestDatabase;
let pool: Pool;
let db: Database;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createPool({
    connectionString: database.appUrl,
    applicationName: "test-invites",
    max: 25,
  });
  db = createDatabase(pool);
});

afterAll(async () => {
  await closePool(pool);
  await database.drop();
});

const as = (userId: string): ServiceContext => ({ db, actor: { userId } });

async function newUser(name = "Person"): Promise<string> {
  const id = newId();
  await pool.query("INSERT INTO users (id, name, email) VALUES ($1, $2, $3)", [
    id,
    name,
    `invite-${id}@example.test`,
  ]);
  return id;
}

async function newTenant(ownerId: string) {
  const created = await createOrganization(as(ownerId), {
    name: "Inviting Co",
    slug: `inv-${newId().slice(-12)}`,
    workspaceName: "General",
  });
  return { organizationId: created.organization.id, workspaceId: created.workspace.id };
}

async function addMember(
  organizationId: string,
  workspaceId: string,
  userId: string,
  role: string,
) {
  await pool.query(
    "INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING",
    [organizationId, userId],
  );
  await pool.query(
    "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)",
    [workspaceId, userId, role],
  );
}

async function invite(ownerId: string, workspaceId: string, maxUses = 1, expiresInHours = 168) {
  const created = await createInvitation(
    as(ownerId),
    workspaceId,
    {
      role: "member",
      maxUses,
      expiresInHours,
    },
    ORIGIN,
  );
  const credential = created.url.split("#")[1] ?? "";
  return { ...created, credential };
}

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "OK";
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
}

async function useCount(invitationId: string): Promise<number> {
  const { rows } = await pool.query("SELECT use_count FROM invitations WHERE id = $1", [
    invitationId,
  ]);
  return rows[0].use_count as number;
}

async function memberCount(workspaceId: string): Promise<number> {
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1",
    [workspaceId],
  );
  return rows[0].n as number;
}

describe("credentials", () => {
  it("are 32 CSPRNG bytes in base64url, linked once, stored only as SHA-256", async () => {
    const owner = await newUser();
    const { workspaceId } = await newTenant(owner);
    const created = await invite(owner, workspaceId);
    expect(created.url).toMatch(new RegExp(`^${ORIGIN}/invite#[A-Za-z0-9_-]{43}$`));
    expect(Buffer.from(created.credential, "base64url")).toHaveLength(32);
    const { rows } = await pool.query("SELECT token_hash FROM invitations WHERE id = $1", [
      created.invitation.id,
    ]);
    expect(rows[0].token_hash).toEqual(hashCredential(created.credential));
  });

  it("never appear in any table: a scan of every text, JSON and binary column (M2 criterion 8)", async () => {
    const owner = await newUser();
    const joiner = await newUser();
    const { workspaceId } = await newTenant(owner);
    const created = await invite(owner, workspaceId, 2);
    await previewInvitation(as(joiner), created.credential);
    await acceptInvitation(as(joiner), created.credential);
    await revokeInvitation(as(owner), workspaceId, created.invitation.id);

    const columns = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'jsonb', 'bytea')`,
    );
    const raw = Buffer.from(created.credential, "base64url");
    for (const { table_name, column_name } of columns.rows) {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM "${table_name}"
          WHERE position($1 in "${column_name}"::text) > 0
             OR position($2::bytea in convert_to("${column_name}"::text, 'UTF8')) > 0`,
        [created.credential, raw],
      );
      expect(rows[0].n, `${table_name}.${column_name}`).toBe(0);
    }
    const audit = await pool.query(
      "SELECT metadata::text AS m FROM audit_log WHERE workspace_id = $1",
      [workspaceId],
    );
    for (const { m } of audit.rows) expect(m).not.toContain(created.credential);
  });
});

describe("invalid credentials (M2 criterion 6)", () => {
  it("expired, revoked, exhausted, malformed, random and deleted-workspace all fail the same way", async () => {
    const owner = await newUser();
    const user = await newUser();
    const { workspaceId } = await newTenant(owner);

    const expired = await invite(owner, workspaceId);
    await pool.query(
      "UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = $1",
      [expired.invitation.id],
    );
    const revoked = await invite(owner, workspaceId);
    await revokeInvitation(as(owner), workspaceId, revoked.invitation.id);
    const exhausted = await invite(owner, workspaceId, 1);
    await acceptInvitation(as(await newUser()), exhausted.credential);

    const doomedOwner = await newUser();
    const doomed = await newTenant(doomedOwner);
    const deleted = await invite(doomedOwner, doomed.workspaceId);
    await deleteWorkspace(as(doomedOwner), doomed.workspaceId);

    const random = Buffer.alloc(32, 7).toString("base64url");
    const cases = {
      expired: expired.credential,
      revoked: revoked.credential,
      exhausted: exhausted.credential,
      malformed: "not-a-credential",
      random,
      deletedWorkspace: deleted.credential,
    };
    for (const [label, credential] of Object.entries(cases)) {
      for (const run of [
        () => previewInvitation(as(user), credential),
        () => acceptInvitation(as(user), credential),
      ]) {
        try {
          await run();
          throw new Error(`${label} succeeded`);
        } catch (error) {
          expect(error, label).toBeInstanceOf(DomainError);
          const domain = error as DomainError;
          expect(
            { code: domain.code, message: domain.message, details: domain.details },
            label,
          ).toEqual({
            code: "INVITATION_INVALID",
            message: INVITATION_INVALID_MESSAGE,
            details: undefined,
          });
        }
      }
    }
  });
});

describe("accepting", () => {
  it("joins the organization and workspace with invited_by and invitation_id, audited", async () => {
    const owner = await newUser("Owner Name");
    const joiner = await newUser("Joiner Name");
    const { organizationId, workspaceId } = await newTenant(owner);
    const created = await invite(owner, workspaceId);
    const preview = await previewInvitation(as(joiner), created.credential);
    expect(preview).toMatchObject({
      role: "member",
      alreadyMember: false,
      workspace: { id: workspaceId },
    });
    expect(await useCount(created.invitation.id)).toBe(0); // preview consumes nothing

    const workspace = await acceptInvitation(as(joiner), created.credential);
    expect(workspace).toMatchObject({ id: workspaceId, role: "member" });
    const { rows } = await pool.query(
      "SELECT role, invited_by, invitation_id FROM workspace_members WHERE workspace_id = $1 AND user_id = $2",
      [workspaceId, joiner],
    );
    expect(rows).toEqual([
      { role: "member", invited_by: owner, invitation_id: created.invitation.id },
    ]);
    const org = await pool.query(
      "SELECT role FROM organization_members WHERE organization_id = $1 AND user_id = $2",
      [organizationId, joiner],
    );
    expect(org.rows).toEqual([{ role: "member" }]);
    const audit = await pool.query(
      "SELECT action, actor_id, target_id FROM audit_log WHERE workspace_id = $1 AND action IN ('invitation.created', 'invitation.accepted', 'workspace.member.joined') ORDER BY id",
      [workspaceId],
    );
    expect(audit.rows).toEqual([
      { action: "invitation.created", actor_id: owner, target_id: created.invitation.id },
      { action: "invitation.accepted", actor_id: joiner, target_id: created.invitation.id },
      { action: "workspace.member.joined", actor_id: joiner, target_id: joiner },
    ]);
    expect(
      (await previewInvitation(as(owner), (await invite(owner, workspaceId)).credential))
        .alreadyMember,
    ).toBe(true);
  });

  it("twenty concurrent accepts of a five-use invitation: five members, use_count 5, fifteen 410s (M2 criterion 5)", async () => {
    const owner = await newUser();
    const { workspaceId } = await newTenant(owner);
    const created = await invite(owner, workspaceId, 5);
    const users = await Promise.all(Array.from({ length: 20 }, () => newUser()));
    const results = await Promise.all(
      users.map((user) => outcome(() => acceptInvitation(as(user), created.credential))),
    );
    expect(results.filter((r) => r === "OK")).toHaveLength(5);
    expect(results.filter((r) => r === "INVITATION_INVALID")).toHaveLength(15);
    expect(await useCount(created.invitation.id)).toBe(5);
    expect(await memberCount(workspaceId)).toBe(6); // the owner and five
  });

  it("the same user accepting twice at once: one membership, one use, one ALREADY_MEMBER", async () => {
    const owner = await newUser();
    const joiner = await newUser();
    const { workspaceId } = await newTenant(owner);
    const created = await invite(owner, workspaceId, 5);
    const results = await Promise.all([
      outcome(() => acceptInvitation(as(joiner), created.credential)),
      outcome(() => acceptInvitation(as(joiner), created.credential)),
    ]);
    expect(results.sort()).toEqual(["ALREADY_MEMBER", "OK"]);
    expect(await useCount(created.invitation.id)).toBe(1);
  });

  it("an existing member gets ALREADY_MEMBER and consumes no use", async () => {
    const owner = await newUser();
    const { workspaceId } = await newTenant(owner);
    const created = await invite(owner, workspaceId, 3);
    expect(await outcome(() => acceptInvitation(as(owner), created.credential))).toBe(
      "ALREADY_MEMBER",
    );
    expect(await useCount(created.invitation.id)).toBe(0);
  });

  it("accepting into a full workspace (500 members) is LIMIT_REACHED and consumes no use", async () => {
    const owner = await newUser();
    const { organizationId, workspaceId } = await newTenant(owner);
    // 499 more members, seeded in one statement each table.
    await pool.query(
      `WITH people AS (
         INSERT INTO users (id, name, email)
         SELECT uuidv7(), 'Filler ' || i, 'filler-' || i || '-' || $1 || '@example.test'
           FROM generate_series(1, 499) AS i RETURNING id)
       , org AS (INSERT INTO organization_members (organization_id, user_id) SELECT $2, id FROM people)
       INSERT INTO workspace_members (workspace_id, user_id, role) SELECT $3, id, 'member' FROM people`,
      [workspaceId, organizationId, workspaceId],
    );
    expect(await memberCount(workspaceId)).toBe(500);
    const created = await invite(owner, workspaceId);
    const joiner = await newUser();
    expect(await outcome(() => acceptInvitation(as(joiner), created.credential))).toBe(
      "LIMIT_REACHED",
    );
    expect(await useCount(created.invitation.id)).toBe(0);
  });

  it("a removed member can rejoin through a new invitation", async () => {
    const owner = await newUser();
    const joiner = await newUser();
    const { workspaceId } = await newTenant(owner);
    await acceptInvitation(as(joiner), (await invite(owner, workspaceId)).credential);
    await removeMember(as(owner), workspaceId, joiner);
    const second = await invite(owner, workspaceId);
    expect((await acceptInvitation(as(joiner), second.credential)).role).toBe("member");
  });
});

describe("managing invitations", () => {
  it("revoking is idempotent, audited once, and keeps people who already joined", async () => {
    const owner = await newUser();
    const joiner = await newUser();
    const { workspaceId } = await newTenant(owner);
    const created = await invite(owner, workspaceId, 3);
    await acceptInvitation(as(joiner), created.credential);
    await revokeInvitation(as(owner), workspaceId, created.invitation.id);
    await revokeInvitation(as(owner), workspaceId, created.invitation.id);
    const { rows } = await pool.query(
      "SELECT revoked_by, revoked_at IS NOT NULL AS revoked FROM invitations WHERE id = $1",
      [created.invitation.id],
    );
    expect(rows).toEqual([{ revoked_by: owner, revoked: true }]);
    const audit = await pool.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'invitation.revoked' AND target_id = $1",
      [created.invitation.id],
    );
    expect(audit.rows[0].n).toBe(1);
    expect(await memberCount(workspaceId)).toBe(2);
    expect(await outcome(() => revokeInvitation(as(owner), workspaceId, newId()))).toBe(
      "NOT_FOUND",
    );
  });

  it("lists with derived status and creator name, never the hash", async () => {
    const owner = await newUser("Creator Person");
    const { workspaceId } = await newTenant(owner);
    const active = await invite(owner, workspaceId, 2);
    const revoked = await invite(owner, workspaceId);
    await revokeInvitation(as(owner), workspaceId, revoked.invitation.id);
    const exhausted = await invite(owner, workspaceId, 1);
    await acceptInvitation(as(await newUser()), exhausted.credential);
    const expired = await invite(owner, workspaceId);
    await pool.query(
      "UPDATE invitations SET expires_at = now() - interval '1 hour' WHERE id = $1",
      [expired.invitation.id],
    );
    const { data } = await listInvitations(as(owner), workspaceId, { limit: 10 });
    const status = Object.fromEntries(data.map((i) => [i.id, i.status]));
    expect(status).toEqual({
      [active.invitation.id]: "active",
      [revoked.invitation.id]: "revoked",
      [exhausted.invitation.id]: "exhausted",
      [expired.invitation.id]: "expired",
    });
    expect(data.every((i) => i.createdByName === "Creator Person")).toBe(true);
    expect(JSON.stringify(data)).not.toMatch(/hash/i);
    const onlyActive = await listInvitations(as(owner), workspaceId, {
      limit: 10,
      status: "active",
    });
    expect(onlyActive.data.map((i) => i.id)).toEqual([active.invitation.id]);
  });

  it("allows at most 50 active invitations per workspace", async () => {
    const owner = await newUser();
    const { workspaceId } = await newTenant(owner);
    for (let i = 0; i < 50; i += 1) await invite(owner, workspaceId);
    expect(await outcome(() => invite(owner, workspaceId))).toBe("LIMIT_REACHED");
  });

  it("members cannot create, list or revoke (FORBIDDEN); outsiders get NOT_FOUND", async () => {
    const owner = await newUser();
    const member = await newUser();
    const admin = await newUser();
    const outsider = await newUser();
    const { organizationId, workspaceId } = await newTenant(owner);
    await addMember(organizationId, workspaceId, member, "member");
    await addMember(organizationId, workspaceId, admin, "admin");
    const created = await invite(owner, workspaceId);
    for (const [user, expected] of [
      [member, "FORBIDDEN"],
      [outsider, "NOT_FOUND"],
    ] as const) {
      expect(await outcome(() => invite(user, workspaceId))).toBe(expected);
      expect(await outcome(() => listInvitations(as(user), workspaceId, { limit: 5 }))).toBe(
        expected,
      );
      expect(
        await outcome(() => revokeInvitation(as(user), workspaceId, created.invitation.id)),
      ).toBe(expected);
    }
    // Admins may manage invitations.
    expect(await outcome(() => invite(admin, workspaceId))).toBe("OK");
  });
});
