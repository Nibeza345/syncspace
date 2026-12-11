import { describe, expect, it } from "vitest";
import {
  ALL_PERMISSIONS,
  decide,
  type Facts,
  organizationMemberActions,
  type OrgRole,
  workspaceMemberActions,
  workspacePermissionsOf,
  type WorkspaceRole,
} from "../src/index.js";

/**
 * PERMISSIONS.md §3, §4.1, §4.4 and §5 as a data table (§7). Every row is
 * one generated test case: permission × role × condition → expected outcome.
 * A permission in the code without rows here, or rows for a permission the
 * code does not know, fails the coverage test (NFR-017).
 *
 * Outcomes: allow, forbidden (403), not_found (404), last_owner (409).
 */

type Outcome = "allow" | "forbidden" | "not_found" | "last_owner";

const ME = "0193a5b2-7c1e-7a10-9f6b-000000000001";
const OTHER = "0193a5b2-7c1e-7a10-9f6b-000000000002";

interface Row {
  permission: string;
  role: string;
  condition: string;
  facts: Facts;
  expected: Outcome;
}

const rows: Row[] = [];
const W_ROLES: readonly WorkspaceRole[] = ["owner", "admin", "member", "guest"];

// ---- helpers that build facts -------------------------------------------------

function ws(
  role: WorkspaceRole | null,
  extra: Partial<Omit<Extract<Facts, { kind: "workspace" }>, "kind">> = {},
): Facts {
  return {
    kind: "workspace",
    actorId: ME,
    actorRole: role,
    actorOrgRole: role === null ? null : "member",
    ownerCount: 2,
    ...extra,
  };
}

function org(
  role: OrgRole | null,
  extra: Partial<Omit<Extract<Facts, { kind: "organization" }>, "kind">> = {},
): Facts {
  return { kind: "organization", actorId: ME, actorRole: role, ownerCount: 2, ...extra };
}

// ---- §4.4 self-service ---------------------------------------------------------

for (const permission of ["account.read", "account.update", "session.list", "session.revoke"]) {
  rows.push(
    {
      permission,
      role: "any",
      condition: "own",
      facts: { kind: "self", actorId: ME, ownerId: ME },
      expected: "allow",
    },
    {
      permission,
      role: "any",
      condition: "another user's",
      facts: { kind: "self", actorId: ME, ownerId: OTHER },
      expected: "not_found",
    },
  );
}
for (const permission of ["org.create", "invitation.preview", "invitation.accept"]) {
  rows.push({
    permission,
    role: "any",
    condition: "authenticated (the credential is checked by the service: 410)",
    facts: { kind: "self", actorId: ME, ownerId: ME },
    expected: "allow",
  });
}

// ---- §3 organization matrix ------------------------------------------------------

const ORG_SIMPLE: Record<string, { owner: Outcome; member: Outcome }> = {
  "org.read": { owner: "allow", member: "allow" },
  "org.update": { owner: "allow", member: "forbidden" },
  "org.delete": { owner: "allow", member: "forbidden" },
  "org.member.list": { owner: "allow", member: "forbidden" },
  "org.workspace.list": { owner: "allow", member: "allow" }, // members: own workspaces only
  "org.workspace.create": { owner: "allow", member: "forbidden" },
  "org.audit.read": { owner: "allow", member: "forbidden" },
};
for (const [permission, expected] of Object.entries(ORG_SIMPLE)) {
  rows.push(
    { permission, role: "owner", condition: "-", facts: org("owner"), expected: expected.owner },
    { permission, role: "member", condition: "-", facts: org("member"), expected: expected.member },
    {
      permission,
      role: "none",
      condition: "not a member / other tenant",
      facts: org(null),
      expected: "not_found",
    },
  );
}

for (const permission of ["org.member.update", "org.member.remove"]) {
  const update = permission === "org.member.update";
  const target = (role: OrgRole | null, userId = OTHER) => ({ userId, role });
  rows.push(
    {
      permission,
      role: "owner",
      condition: "target member",
      facts: org("owner", {
        target: target("member"),
        ...(update ? { newRole: "owner" as const } : {}),
      }),
      expected: "allow",
    },
    {
      permission,
      role: "owner",
      condition: "target another owner, two owners",
      facts: org("owner", {
        target: target("owner"),
        ...(update ? { newRole: "member" as const } : {}),
      }),
      expected: "allow",
    },
    {
      permission,
      role: "owner",
      condition: "self, sole owner",
      facts: org("owner", {
        ownerCount: 1,
        target: target("owner", ME),
        ...(update ? { newRole: "member" as const } : {}),
      }),
      expected: "last_owner",
    },
    {
      permission,
      role: "owner",
      condition: "self, another owner exists",
      facts: org("owner", {
        target: target("owner", ME),
        ...(update ? { newRole: "member" as const } : {}),
      }),
      expected: "allow",
    },
    {
      permission,
      role: "owner",
      condition: "target not a member",
      facts: org("owner", { target: target(null) }),
      expected: "not_found",
    },
    {
      permission,
      role: "member",
      condition: "target member",
      facts: org("member", { target: target("member") }),
      expected: "forbidden",
    },
    {
      permission,
      role: "none",
      condition: "not a member / other tenant",
      facts: org(null, { target: target("member") }),
      expected: "not_found",
    },
  );
}

// org.workspace.claim is checked against a workspace; the organization role decides.
rows.push(
  {
    permission: "org.workspace.claim",
    role: "org owner",
    condition: "not in the workspace",
    facts: ws(null, { actorOrgRole: "owner" }),
    expected: "allow",
  },
  {
    permission: "org.workspace.claim",
    role: "org owner",
    condition: "already a member",
    facts: ws("member", { actorOrgRole: "owner" }),
    expected: "allow",
  },
  {
    permission: "org.workspace.claim",
    role: "org member",
    condition: "in the workspace",
    facts: ws("member", { actorOrgRole: "member" }),
    expected: "forbidden",
  },
  {
    permission: "org.workspace.claim",
    role: "org member",
    condition: "not in the workspace",
    facts: ws(null, { actorOrgRole: "member" }),
    expected: "not_found",
  },
  {
    permission: "org.workspace.claim",
    role: "none",
    condition: "other organization",
    facts: ws(null, { actorOrgRole: null }),
    expected: "not_found",
  },
);

// ---- §4.1 workspace matrix -------------------------------------------------------

const WS_SIMPLE: Record<string, Record<WorkspaceRole, Outcome>> = {
  "workspace.read": { owner: "allow", admin: "allow", member: "allow", guest: "allow" },
  "workspace.update": {
    owner: "allow",
    admin: "forbidden",
    member: "forbidden",
    guest: "forbidden",
  },
  "workspace.delete": {
    owner: "allow",
    admin: "forbidden",
    member: "forbidden",
    guest: "forbidden",
  },
  "member.list": { owner: "allow", admin: "allow", member: "allow", guest: "allow" }, // guests: filtered
  "invitation.create": { owner: "allow", admin: "allow", member: "forbidden", guest: "forbidden" },
  "invitation.list": { owner: "allow", admin: "allow", member: "forbidden", guest: "forbidden" },
  "invitation.revoke": { owner: "allow", admin: "allow", member: "forbidden", guest: "forbidden" },
  "audit.read": { owner: "allow", admin: "allow", member: "forbidden", guest: "forbidden" },
  "presence.read": { owner: "allow", admin: "allow", member: "allow", guest: "allow" }, // guests: filtered
};
for (const [permission, expected] of Object.entries(WS_SIMPLE)) {
  for (const role of W_ROLES) {
    rows.push({ permission, role, condition: "-", facts: ws(role), expected: expected[role] });
  }
  rows.push({
    permission,
    role: "none",
    condition: "not a member / other tenant",
    facts: ws(null),
    expected: "not_found",
  });
  rows.push({
    permission,
    role: "none",
    condition: "organization owner who has not joined",
    facts: ws(null, { actorOrgRole: "owner" }),
    expected: "not_found",
  });
}

rows.push(
  {
    permission: "workspace.leave",
    role: "owner",
    condition: "another owner exists",
    facts: ws("owner"),
    expected: "allow",
  },
  {
    permission: "workspace.leave",
    role: "owner",
    condition: "sole owner",
    facts: ws("owner", { ownerCount: 1 }),
    expected: "last_owner",
  },
  {
    permission: "workspace.leave",
    role: "admin",
    condition: "-",
    facts: ws("admin"),
    expected: "allow",
  },
  {
    permission: "workspace.leave",
    role: "member",
    condition: "-",
    facts: ws("member"),
    expected: "allow",
  },
  {
    permission: "workspace.leave",
    role: "guest",
    condition: "-",
    facts: ws("guest"),
    expected: "allow",
  },
  {
    permission: "workspace.leave",
    role: "none",
    condition: "not a member / other tenant",
    facts: ws(null),
    expected: "not_found",
  },
);

// ---- §5 role-change rules (member.role.update) ------------------------------------
// [actor][target role][new role] for a target other than the actor.
const A = "allow" as const;
const F = "forbidden" as const;
const ROLE_CHANGE: Record<WorkspaceRole, Record<WorkspaceRole, Record<WorkspaceRole, Outcome>>> = {
  owner: {
    owner: { owner: A, admin: A, member: A, guest: A },
    admin: { owner: A, admin: A, member: A, guest: A },
    member: { owner: A, admin: A, member: A, guest: A },
    guest: { owner: A, admin: A, member: A, guest: A },
  },
  admin: {
    owner: { owner: F, admin: F, member: F, guest: F },
    admin: { owner: F, admin: F, member: F, guest: F },
    member: { owner: F, admin: F, member: A, guest: A },
    guest: { owner: F, admin: F, member: A, guest: A },
  },
  member: {
    owner: { owner: F, admin: F, member: F, guest: F },
    admin: { owner: F, admin: F, member: F, guest: F },
    member: { owner: F, admin: F, member: F, guest: F },
    guest: { owner: F, admin: F, member: F, guest: F },
  },
  guest: {
    owner: { owner: F, admin: F, member: F, guest: F },
    admin: { owner: F, admin: F, member: F, guest: F },
    member: { owner: F, admin: F, member: F, guest: F },
    guest: { owner: F, admin: F, member: F, guest: F },
  },
};
// The actor changing their own role (rule 2), with another owner present.
const SELF_CHANGE: Record<WorkspaceRole, Record<WorkspaceRole, Outcome>> = {
  owner: { owner: F, admin: A, member: A, guest: A },
  admin: { owner: F, admin: F, member: F, guest: F },
  member: { owner: F, admin: F, member: F, guest: F },
  guest: { owner: F, admin: F, member: F, guest: F },
};
for (const actor of W_ROLES) {
  for (const targetRole of W_ROLES) {
    for (const newRole of W_ROLES) {
      rows.push({
        permission: "member.role.update",
        role: actor,
        condition: `target ${targetRole} → ${newRole}`,
        facts: ws(actor, { target: { userId: OTHER, role: targetRole }, newRole }),
        expected: ROLE_CHANGE[actor][targetRole][newRole],
      });
    }
  }
  for (const newRole of W_ROLES) {
    rows.push({
      permission: "member.role.update",
      role: actor,
      condition: `self → ${newRole}, another owner exists`,
      facts: ws(actor, { target: { userId: ME, role: actor }, newRole }),
      expected: SELF_CHANGE[actor][newRole],
    });
  }
}
rows.push(
  {
    permission: "member.role.update",
    role: "owner",
    condition: "self → member, sole owner",
    facts: ws("owner", { ownerCount: 1, target: { userId: ME, role: "owner" }, newRole: "member" }),
    expected: "last_owner",
  },
  {
    permission: "member.role.update",
    role: "owner",
    condition: "target not a member",
    facts: ws("owner", { target: { userId: OTHER, role: null }, newRole: "member" }),
    expected: "not_found",
  },
  {
    permission: "member.role.update",
    role: "admin",
    condition: "target not a member",
    facts: ws("admin", { target: { userId: OTHER, role: null }, newRole: "member" }),
    expected: "not_found",
  },
  {
    permission: "member.role.update",
    role: "none",
    condition: "not a member / other tenant",
    facts: ws(null, { target: { userId: OTHER, role: "member" }, newRole: "guest" }),
    expected: "not_found",
  },
);

// ---- member.remove --------------------------------------------------------------
const REMOVE: Record<WorkspaceRole, Record<WorkspaceRole, Outcome>> = {
  owner: { owner: A, admin: A, member: A, guest: A },
  admin: { owner: F, admin: F, member: A, guest: A },
  member: { owner: F, admin: F, member: F, guest: F },
  guest: { owner: F, admin: F, member: F, guest: F },
};
for (const actor of W_ROLES) {
  for (const targetRole of W_ROLES) {
    rows.push({
      permission: "member.remove",
      role: actor,
      condition: `target ${targetRole}`,
      facts: ws(actor, { target: { userId: OTHER, role: targetRole } }),
      expected: REMOVE[actor][targetRole],
    });
  }
  rows.push({
    permission: "member.remove",
    role: actor,
    condition: "self (use leave)",
    facts: ws(actor, { target: { userId: ME, role: actor } }),
    expected: "forbidden",
  });
}
rows.push(
  {
    permission: "member.remove",
    role: "owner",
    condition: "target not a member",
    facts: ws("owner", { target: { userId: OTHER, role: null } }),
    expected: "not_found",
  },
  {
    permission: "member.remove",
    role: "owner",
    condition: "target the sole owner",
    facts: ws("owner", { ownerCount: 1, target: { userId: OTHER, role: "owner" } }),
    expected: "last_owner",
  },
  {
    permission: "member.remove",
    role: "none",
    condition: "not a member / other tenant",
    facts: ws(null, { target: { userId: OTHER, role: "member" } }),
    expected: "not_found",
  },
);

// ---- the generated cases ------------------------------------------------------------

function outcome(permission: string, facts: Facts): Outcome {
  const decision = decide(permission, facts);
  if (decision.allowed) return "allow";
  if (decision.reason === "unknown_permission") throw new Error(`unknown permission ${permission}`);
  return decision.reason;
}

describe("policy matrix (PERMISSIONS §3, §4.1, §4.4, §5)", () => {
  it.each(rows.map((row) => [row.permission, row.role, row.condition, row.expected, row] as const))(
    "%s | %s | %s → %s",
    (_permission, _role, _condition, _expected, row) => {
      expect(outcome(row.permission, row.facts)).toBe(row.expected);
    },
  );
});

describe("matrix coverage", () => {
  it("has rows for exactly the permissions the code implements", () => {
    const inTable = [...new Set(rows.map((row) => row.permission))].sort();
    expect(inTable).toEqual([...ALL_PERMISSIONS].sort());
  });

  it("covers every role, and outsiders, for every organization and workspace permission", () => {
    for (const permission of ALL_PERMISSIONS) {
      const roles = new Set(rows.filter((row) => row.permission === permission).map((r) => r.role));
      if (permission.startsWith("org.") && permission !== "org.create") {
        const expected =
          permission === "org.workspace.claim"
            ? ["org owner", "org member", "none"]
            : ["owner", "member", "none"];
        for (const role of expected) expect(roles, `${permission} × ${role}`).toContain(role);
      } else if (
        ![
          "account.read",
          "account.update",
          "session.list",
          "session.revoke",
          "org.create",
          "invitation.preview",
          "invitation.accept",
        ].includes(permission)
      ) {
        for (const role of [...W_ROLES, "none"])
          expect(roles, `${permission} × ${role}`).toContain(role);
      }
    }
  });

  it("denies unknown permissions (default deny)", () => {
    for (const permission of ["channel.create", "", "workspace.destroy", "account.delete"]) {
      expect(decide(permission, ws("owner"))).toEqual({
        allowed: false,
        reason: "unknown_permission",
      });
      expect(decide(permission, org("owner"))).toEqual({
        allowed: false,
        reason: "unknown_permission",
      });
    }
  });

  it(`generates ${rows.length} cases`, () => {
    expect(rows.length).toBeGreaterThan(150);
  });
});

describe("derived views used by the UI (the server re-checks every action)", () => {
  it("lists exactly the permissions the policy grants", () => {
    expect(workspacePermissionsOf(ws("admin") as Extract<Facts, { kind: "workspace" }>)).toEqual([
      "workspace.read",
      "workspace.leave",
      "member.list",
      "member.role.update",
      "member.remove",
      "invitation.create",
      "invitation.list",
      "invitation.revoke",
      "audit.read",
      "presence.read",
    ]);
  });

  it("offers an admin only member ↔ guest, and nothing on owners", () => {
    const admin = ws("admin") as Extract<Facts, { kind: "workspace" }>;
    expect(workspaceMemberActions(admin, { userId: OTHER, role: "member" })).toEqual({
      roles: ["guest"],
      remove: true,
    });
    expect(workspaceMemberActions(admin, { userId: OTHER, role: "owner" })).toEqual({
      roles: [],
      remove: false,
    });
    const soleOwner = ws("owner", { ownerCount: 1 }) as Extract<Facts, { kind: "workspace" }>;
    expect(workspaceMemberActions(soleOwner, { userId: ME, role: "owner" })).toEqual({
      roles: [],
      remove: false,
    });
    const orgOwner = org("owner", { ownerCount: 1 }) as Extract<Facts, { kind: "organization" }>;
    expect(organizationMemberActions(orgOwner, { userId: ME, role: "owner" })).toEqual({
      roles: [],
      remove: false,
    });
  });
});
