import {
  claimWorkspace,
  createOrganization,
  createWorkspaceIn,
  deleteOrganization,
  deleteWorkspace,
  DomainError,
  getOrganization,
  getWorkspace,
  leaveWorkspace,
  listMembers,
  listMyTenancy,
  listWorkspaceAudit,
  removeMember,
  removeOrganizationMember,
  type ServiceContext,
  updateMemberRole,
  updateOrganizationMemberRole,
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
 * Tenancy services against a real, migrated PostgreSQL (no mocks): the
 * last-owner invariant under concurrency, removal, claims, soft deletes and
 * the audit trail. ROADMAP M2 criteria 4, 7, 9 (audit rows) and 10.
 */

let database: TestDatabase;
let pool: Pool;
let db: Database;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createPool({
    connectionString: database.appUrl,
    applicationName: "test-tenancy",
    max: 25,
  });
  db = createDatabase(pool);
});

afterAll(async () => {
  await closePool(pool);
  await database.drop();
});

async function newUser(name = "Member"): Promise<string> {
  const id = newId();
  await pool.query("INSERT INTO users (id, name, email) VALUES ($1, $2, $3)", [
    id,
    name,
    `user-${id}@example.test`,
  ]);
  return id;
}

const as = (userId: string): ServiceContext => ({ db, actor: { userId } });

/** A fresh organization (slug unique per test) with its first workspace. */
async function newTenant(ownerId: string) {
  const slug = `t-${newId().slice(-12)}`;
  const created = await createOrganization(as(ownerId), {
    name: "Tenant",
    slug,
    workspaceName: "General",
  });
  return { organizationId: created.organization.id, workspaceId: created.workspace.id };
}

/** Seeds a member directly (invitations arrive in M2b). */
async function addMember(
  organizationId: string,
  workspaceId: string,
  userId: string,
  role: "owner" | "admin" | "member" | "guest",
  orgRole: "owner" | "member" = "member",
) {
  await pool.query(
    "INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [organizationId, userId, orgRole],
  );
  await pool.query(
    "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)",
    [workspaceId, userId, role],
  );
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "OK";
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
}

async function owners(workspaceId: string): Promise<number> {
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1 AND role = 'owner'",
    [workspaceId],
  );
  return rows[0].n as number;
}

async function auditActions(workspaceId: string): Promise<string[]> {
  const { rows } = await pool.query(
    "SELECT action FROM audit_log WHERE workspace_id = $1 ORDER BY id",
    [workspaceId],
  );
  return rows.map((row: { action: string }) => row.action);
}

describe("account bootstrap", () => {
  it("creates the organization and a first workspace owned by the creator, audited", async () => {
    const owner = await newUser("Founder");
    const { organizationId, workspaceId } = await newTenant(owner);
    const me = await listMyTenancy(as(owner));
    expect(me.organizations.map((o) => [o.id, o.role])).toEqual([[organizationId, "owner"]]);
    expect(me.workspaces.map((w) => [w.id, w.role, w.slug])).toEqual([
      [workspaceId, "owner", "general"],
    ]);
    expect(await auditActions(workspaceId)).toEqual(["workspace.created"]);
    const org = await pool.query(
      "SELECT action FROM audit_log WHERE organization_id = $1 AND workspace_id IS NULL",
      [organizationId],
    );
    expect(org.rows).toEqual([{ action: "organization.created" }]);
  });

  it("refuses a taken organization slug with NAME_TAKEN, also when two requests race", async () => {
    const slug = `race-${newId().slice(-10)}`;
    const results = await Promise.all(
      [await newUser(), await newUser()].map((user) =>
        codeOf(() =>
          createOrganization(as(user), { name: "Race", slug, workspaceName: "General" }),
        ),
      ),
    );
    expect(results.sort()).toEqual(["NAME_TAKEN", "OK"]);
  });
});

describe("last-owner invariant under concurrency (M2 criterion 7)", () => {
  it("two owners demoting themselves at once: one succeeds, the other gets LAST_OWNER", async () => {
    const a = await newUser();
    const b = await newUser();
    const { organizationId, workspaceId } = await newTenant(a);
    await addMember(organizationId, workspaceId, b, "owner");
    const results = await Promise.all([
      codeOf(() => updateMemberRole(as(a), workspaceId, a, "member")),
      codeOf(() => updateMemberRole(as(b), workspaceId, b, "member")),
    ]);
    expect(results.sort()).toEqual(["LAST_OWNER", "OK"]);
    expect(await owners(workspaceId)).toBe(1);
  });

  it("two owners leaving at once: one leaves, the other gets LAST_OWNER", async () => {
    const a = await newUser();
    const b = await newUser();
    const { organizationId, workspaceId } = await newTenant(a);
    await addMember(organizationId, workspaceId, b, "owner");
    const results = await Promise.all([
      codeOf(() => leaveWorkspace(as(a), workspaceId)),
      codeOf(() => leaveWorkspace(as(b), workspaceId)),
    ]);
    expect(results.sort()).toEqual(["LAST_OWNER", "OK"]);
    expect(await owners(workspaceId)).toBe(1);
  });

  it("two owners demoting each other at once leave exactly one owner", async () => {
    const a = await newUser();
    const b = await newUser();
    const { organizationId, workspaceId } = await newTenant(a);
    await addMember(organizationId, workspaceId, b, "owner");
    const results = await Promise.all([
      codeOf(() => updateMemberRole(as(a), workspaceId, b, "member")),
      codeOf(() => updateMemberRole(as(b), workspaceId, a, "member")),
    ]);
    // The second, run after the first commits, finds its actor demoted.
    expect(results.sort()).toEqual(["FORBIDDEN", "OK"]);
    expect(await owners(workspaceId)).toBe(1);
  });

  it("two organization owners demoting themselves at once: one gets LAST_OWNER", async () => {
    const a = await newUser();
    const b = await newUser();
    const { organizationId } = await newTenant(a);
    await pool.query("INSERT INTO organization_members VALUES ($1, $2, 'owner')", [
      organizationId,
      b,
    ]);
    const results = await Promise.all([
      codeOf(() => updateOrganizationMemberRole(as(a), organizationId, a, "member")),
      codeOf(() => updateOrganizationMemberRole(as(b), organizationId, b, "member")),
    ]);
    expect(results.sort()).toEqual(["LAST_OWNER", "OK"]);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM organization_members WHERE organization_id = $1 AND role = 'owner'",
      [organizationId],
    );
    expect(rows[0].n).toBe(1);
  });

  it("twenty concurrent role changes end consistent, with one audit row per applied change", async () => {
    const owner = await newUser();
    const target = await newUser();
    const { organizationId, workspaceId } = await newTenant(owner);
    await addMember(organizationId, workspaceId, target, "member");
    const roles = ["admin", "member", "guest", "admin", "member"] as const;
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        codeOf(() => updateMemberRole(as(owner), workspaceId, target, roles[i % roles.length]!)),
      ),
    );
    expect(results.every((code) => code === "OK")).toBe(true);
    const { rows } = await pool.query<{ metadata: { from: string; to: string } }>(
      "SELECT metadata FROM audit_log WHERE workspace_id = $1 AND action = 'workspace.member.role_changed' ORDER BY id",
      [workspaceId],
    );
    // A chain: each change starts where the previous ended, no lost update.
    let current = "member";
    for (const { metadata } of rows) {
      expect(metadata.from).toBe(current);
      expect(metadata.to).not.toBe(current);
      current = metadata.to;
    }
    const final = await pool.query(
      "SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2",
      [workspaceId, target],
    );
    expect(final.rows[0].role).toBe(current);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(20);
  });
});

describe("admins cannot escalate (M2 criterion 4)", () => {
  it("refuses each forbidden change with FORBIDDEN", async () => {
    const owner = await newUser();
    const admin = await newUser();
    const otherAdmin = await newUser();
    const member = await newUser();
    const { organizationId, workspaceId } = await newTenant(owner);
    await addMember(organizationId, workspaceId, admin, "admin");
    await addMember(organizationId, workspaceId, otherAdmin, "admin");
    await addMember(organizationId, workspaceId, member, "member");
    const ctx = as(admin);
    expect(await codeOf(() => updateMemberRole(ctx, workspaceId, admin, "owner"))).toBe(
      "FORBIDDEN",
    );
    expect(await codeOf(() => updateMemberRole(ctx, workspaceId, admin, "member"))).toBe(
      "FORBIDDEN",
    );
    expect(await codeOf(() => updateMemberRole(ctx, workspaceId, member, "admin"))).toBe(
      "FORBIDDEN",
    );
    expect(await codeOf(() => updateMemberRole(ctx, workspaceId, member, "owner"))).toBe(
      "FORBIDDEN",
    );
    expect(await codeOf(() => updateMemberRole(ctx, workspaceId, owner, "member"))).toBe(
      "FORBIDDEN",
    );
    expect(await codeOf(() => updateMemberRole(ctx, workspaceId, otherAdmin, "member"))).toBe(
      "FORBIDDEN",
    );
    expect(await codeOf(() => removeMember(ctx, workspaceId, owner))).toBe("FORBIDDEN");
    expect(await codeOf(() => removeMember(ctx, workspaceId, otherAdmin))).toBe("FORBIDDEN");
    // What an admin may do: member ↔ guest, and remove members.
    expect(await codeOf(() => updateMemberRole(ctx, workspaceId, member, "guest"))).toBe("OK");
    expect(await codeOf(() => removeMember(ctx, workspaceId, member))).toBe("OK");
  });
});

describe("removal", () => {
  it("a removed member gets NOT_FOUND on the next request (no caching)", async () => {
    const owner = await newUser();
    const member = await newUser();
    const { organizationId, workspaceId } = await newTenant(owner);
    await addMember(organizationId, workspaceId, member, "member");
    expect((await getWorkspace(as(member), workspaceId)).role).toBe("member");
    await removeMember(as(owner), workspaceId, member);
    expect(await codeOf(() => getWorkspace(as(member), workspaceId))).toBe("NOT_FOUND");
    expect(await codeOf(() => listMembers(as(member), workspaceId, { limit: 10 }))).toBe(
      "NOT_FOUND",
    );
    expect(await auditActions(workspaceId)).toContain("workspace.member.removed");
  });

  it("the audit log names former members from users, and erased users as 'Deleted user'", async () => {
    const owner = await newUser("Olive Owner");
    const member = await newUser("Fiona Former");
    const { organizationId, workspaceId } = await newTenant(owner);
    await addMember(organizationId, workspaceId, member, "member");
    await updateMemberRole(as(owner), workspaceId, member, "guest");
    await removeMember(as(owner), workspaceId, member);

    const { data } = await listWorkspaceAudit(as(owner), workspaceId, { limit: 10 });
    const removal = data.find((entry) => entry.action === "workspace.member.removed");
    expect(removal).toMatchObject({ actorName: "Olive Owner", targetName: "Fiona Former" });

    // Operator erasure (SCHEMA §5) renames the user; the log follows.
    await pool.query("UPDATE users SET name = 'Deleted user' WHERE id = $1", [member]);
    const after = await listWorkspaceAudit(as(owner), workspaceId, { limit: 10 });
    for (const entry of after.data.filter((e) => e.targetId === member)) {
      expect(entry.targetName).toBe("Deleted user");
    }
    // Non-user targets carry no name.
    const created = after.data.find((entry) => entry.action === "workspace.created");
    expect(created?.targetName).toBeNull();
  });

  it("removing an organization member removes all their workspace memberships", async () => {
    const owner = await newUser();
    const member = await newUser();
    const { organizationId, workspaceId } = await newTenant(owner);
    const second = await createWorkspaceIn(as(owner), organizationId, {
      name: "Second",
      slug: "second",
    });
    await addMember(organizationId, workspaceId, member, "member");
    await pool.query(
      "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')",
      [second.id, member],
    );
    await removeOrganizationMember(as(owner), organizationId, member);
    const left = await pool.query(
      "SELECT count(*)::int AS n FROM workspace_members WHERE user_id = $1 AND workspace_id IN ($2, $3)",
      [member, workspaceId, second.id],
    );
    expect(left.rows[0].n).toBe(0);
    expect(await auditActions(second.id)).toContain("workspace.member.removed");
    expect(await codeOf(() => getOrganization(as(member), organizationId))).toBe("NOT_FOUND");
  });

  it("refuses to remove an organization member who is a workspace's only owner", async () => {
    const owner = await newUser();
    const member = await newUser();
    const { organizationId } = await newTenant(owner);
    // The member owns a workspace alone.
    const workspace = await createWorkspaceIn(as(owner), organizationId, {
      name: "Theirs",
      slug: "theirs",
    });
    await pool.query("INSERT INTO organization_members VALUES ($1, $2, 'member')", [
      organizationId,
      member,
    ]);
    await pool.query(
      "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
      [workspace.id, member],
    );
    await leaveWorkspace(as(owner), workspace.id);
    expect(await codeOf(() => removeOrganizationMember(as(owner), organizationId, member))).toBe(
      "LAST_OWNER",
    );
  });
});

describe("organization owners and workspaces (M2 criterion 10)", () => {
  it("sees NOT_FOUND for a workspace they have not joined until they claim it; the claim is audited", async () => {
    const orgOwner = await newUser();
    const workspaceOwner = await newUser();
    const { organizationId } = await newTenant(orgOwner);
    const workspace = await createWorkspaceIn(as(orgOwner), organizationId, {
      name: "Private",
      slug: "private",
    });
    await pool.query("INSERT INTO organization_members VALUES ($1, $2, 'member')", [
      organizationId,
      workspaceOwner,
    ]);
    await pool.query(
      "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
      [workspace.id, workspaceOwner],
    );
    await leaveWorkspace(as(orgOwner), workspace.id);

    expect(await codeOf(() => getWorkspace(as(orgOwner), workspace.id))).toBe("NOT_FOUND");
    expect(await codeOf(() => listMembers(as(orgOwner), workspace.id, { limit: 10 }))).toBe(
      "NOT_FOUND",
    );
    expect(await codeOf(() => listWorkspaceAudit(as(orgOwner), workspace.id, { limit: 10 }))).toBe(
      "NOT_FOUND",
    );
    // An organization member who is not an owner cannot claim.
    const plain = await newUser();
    await pool.query("INSERT INTO organization_members VALUES ($1, $2, 'member')", [
      organizationId,
      plain,
    ]);
    expect(await codeOf(() => claimWorkspace(as(plain), workspace.id))).toBe("NOT_FOUND");

    const claimed = await claimWorkspace(as(orgOwner), workspace.id);
    expect(claimed.role).toBe("owner");
    expect((await getWorkspace(as(orgOwner), workspace.id)).role).toBe("owner");
    const { rows } = await pool.query(
      "SELECT actor_id, target_id, metadata FROM audit_log WHERE workspace_id = $1 AND action = 'workspace.claimed'",
      [workspace.id],
    );
    expect(rows).toEqual([
      { actor_id: orgOwner, target_id: orgOwner, metadata: { previousRole: null, role: "owner" } },
    ]);
  });
});

describe("soft deletes", () => {
  it("a deleted workspace is NOT_FOUND everywhere and leaves the member lists", async () => {
    const owner = await newUser();
    const { workspaceId } = await newTenant(owner);
    await deleteWorkspace(as(owner), workspaceId);
    for (const run of [
      () => getWorkspace(as(owner), workspaceId),
      () => listMembers(as(owner), workspaceId, { limit: 10 }),
      () => listWorkspaceAudit(as(owner), workspaceId, { limit: 10 }),
      () => updateMemberRole(as(owner), workspaceId, owner, "member"),
      () => deleteWorkspace(as(owner), workspaceId),
    ]) {
      expect(await codeOf(run)).toBe("NOT_FOUND");
    }
    expect((await listMyTenancy(as(owner))).workspaces.map((w) => w.id)).not.toContain(workspaceId);
  });

  it("a deleted organization hides itself and all its workspaces", async () => {
    const owner = await newUser();
    const { organizationId, workspaceId } = await newTenant(owner);
    await deleteOrganization(as(owner), organizationId);
    expect(await codeOf(() => getOrganization(as(owner), organizationId))).toBe("NOT_FOUND");
    expect(await codeOf(() => getWorkspace(as(owner), workspaceId))).toBe("NOT_FOUND");
    const me = await listMyTenancy(as(owner));
    expect(me.organizations).toEqual([]);
    expect(me.workspaces).toEqual([]);
  });
});

describe("member list visibility (PERMISSIONS §4.1)", () => {
  it("returns emails to owners and admins only, and a guest sees only themselves (until M3)", async () => {
    const owner = await newUser();
    const member = await newUser();
    const guest = await newUser();
    const { organizationId, workspaceId } = await newTenant(owner);
    await addMember(organizationId, workspaceId, member, "member");
    await addMember(organizationId, workspaceId, guest, "guest");

    const byOwner = await listMembers(as(owner), workspaceId, { limit: 10 });
    expect(byOwner.data).toHaveLength(3);
    expect(byOwner.data.every((m) => m.user.email !== undefined)).toBe(true);

    const byMember = await listMembers(as(member), workspaceId, { limit: 10 });
    expect(byMember.data).toHaveLength(3);
    expect(byMember.data.every((m) => m.user.email === undefined)).toBe(true);
    expect(byMember.data.every((m) => m.actions.roles.length === 0 && !m.actions.remove)).toBe(
      true,
    );

    const byGuest = await listMembers(as(guest), workspaceId, { limit: 10 });
    expect(byGuest.data.map((m) => m.user.id)).toEqual([guest]);
  });

  it("pages with an opaque cursor", async () => {
    const owner = await newUser();
    const { organizationId, workspaceId } = await newTenant(owner);
    for (let i = 0; i < 4; i += 1) {
      await addMember(organizationId, workspaceId, await newUser(), "member");
    }
    const first = await listMembers(as(owner), workspaceId, { limit: 2 });
    expect(first.data).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await listMembers(as(owner), workspaceId, {
      limit: 10,
      cursor: first.nextCursor ?? undefined,
    });
    const ids = [...first.data, ...second.data].map((m) => m.user.id);
    expect(new Set(ids).size).toBe(5);
    expect(
      await codeOf(() => listMembers(as(owner), workspaceId, { limit: 2, cursor: "bad" })),
    ).toBe("BAD_REQUEST");
  });
});
