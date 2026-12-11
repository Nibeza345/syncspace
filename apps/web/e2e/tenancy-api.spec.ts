import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { ENDPOINTS, type EndpointSpec } from "@syncspace/contracts";
import {
  createTenant,
  errorWithoutRequestId,
  newAccount,
  signedInUser,
  signUp,
  type Tenant,
  uniqueIp,
  uniqueSlug,
} from "./support/clients";
import { MAIN_URL } from "./support/server";
import { seedMember, seedOrganizationMember } from "./support/db";

const NONEXISTENT = "0193a5b2-7c1e-7a10-9f6b-0000deadbeef";

function pathFor(spec: EndpointSpec, ids: Record<string, string>): string {
  const path = spec.path.replace(/\{(\w+)\}/g, (_, name: string) => ids[name] ?? NONEXISTENT);
  return `/api/v1${path}${spec.exampleQuery === undefined ? "" : `?${spec.exampleQuery}`}`;
}

async function send(
  client: Awaited<ReturnType<typeof signedInUser>>["client"],
  spec: EndpointSpec,
  ids: Record<string, string>,
) {
  return client.fetch(pathFor(spec, ids), {
    method: spec.method,
    ...(spec.exampleBody === undefined ? {} : { data: spec.exampleBody }),
  });
}

/**
 * Cross-tenant negatives, generated from the endpoint catalogue (THREAT_MODEL
 * M-35, ROADMAP M2 criterion 3): for every organization-, workspace- and
 * conversation-scoped endpoint, a user from another organization, and a
 * member of the same organization who is not in the workspace, get 404 with
 * a body identical to the one for an unknown ID. For conversation-scoped
 * endpoints, a workspace member outside a private channel, and a guest
 * outside a public channel, get the same 404 (PERMISSIONS §4.2).
 */
test.describe("cross-tenant access (generated from ENDPOINTS)", () => {
  let victim: Tenant;
  let victimMemberId: string;
  let victimInvitationId: string;
  /** A private channel of the victim workspace, with one message. */
  let victimPrivate: { conversationId: string; messageId: string };
  /** A public channel of the victim workspace, with one message. */
  let victimPublic: { conversationId: string; messageId: string };

  test.beforeAll(async () => {
    const owner = await signedInUser("victim-owner");
    victim = await createTenant(owner.client);
    const invitation = await owner.client.post(
      `/api/v1/workspaces/${victim.workspaceId}/invitations`,
      {
        data: { role: "member" },
      },
    );
    victimInvitationId = (await invitation.json()).data.invitation.id;
    const member = await signedInUser("victim-member");
    victimMemberId = member.userId;
    await seedMember(victim.organizationId, victim.workspaceId, member.userId, "member");
    const channelWithMessage = async (name: string, visibility: "public" | "private") => {
      const channel = await owner.client.post(`/api/v1/workspaces/${victim.workspaceId}/channels`, {
        data: { name, visibility },
      });
      expect(channel.status()).toBe(201);
      const conversationId = (await channel.json()).data.id as string;
      const message = await owner.client.post(`/api/v1/conversations/${conversationId}/messages`, {
        data: { clientMessageId: randomUUID(), body: "Victim's message" },
      });
      expect(message.status()).toBe(201);
      return { conversationId, messageId: (await message.json()).data.id as string };
    };
    victimPrivate = await channelWithMessage("victim-private", "private");
    victimPublic = await channelWithMessage("victim-public", "public");
  });

  const scoped = ENDPOINTS.filter((spec) => spec.scope !== "account");

  test("the catalogue has every tenant-scoped endpoint", () => {
    // 9 organization-scoped; 16 workspace-scoped (3 invitations in M2b, 4
    // conversation lists and creation in M3a); 16 conversation-scoped (M3a).
    expect(scoped.length).toBe(41);
    expect(scoped.filter((spec) => spec.scope === "conversation")).toHaveLength(16);
  });

  for (const spec of scoped) {
    test(`${spec.method} ${spec.path} → 404, identical to an unknown ID`, async () => {
      // A user from another organization, with a tenant of their own.
      const outsider = await signedInUser("outsider");
      await createTenant(outsider.client);
      const real = {
        organizationId: victim.organizationId,
        workspaceId: victim.workspaceId,
        userId: victimMemberId,
        invitationId: victimInvitationId,
        ...victimPrivate,
      };
      const foreign = await send(outsider.client, spec, real);
      const unknown = await send(outsider.client, spec, {});
      const malformed = await outsider.client.fetch(
        pathFor(spec, {
          organizationId: "not-an-id",
          workspaceId: "not-an-id",
          userId: "x",
          invitationId: "x",
          conversationId: "not-an-id",
          messageId: "x",
        }),
        { method: spec.method, ...(spec.exampleBody ? { data: spec.exampleBody } : {}) },
      );
      expect(foreign.status(), "foreign").toBe(404);
      expect(unknown.status(), "unknown").toBe(404);
      expect(malformed.status(), "malformed").toBe(404);
      const expected = await errorWithoutRequestId(unknown);
      expect(await errorWithoutRequestId(foreign)).toEqual(expected);
      expect(await errorWithoutRequestId(malformed)).toEqual(expected);

      if (spec.scope === "conversation") {
        // Same workspace, outside a private channel; a guest outside a public one.
        const insider = await signedInUser("insider");
        await seedMember(victim.organizationId, victim.workspaceId, insider.userId, "member");
        const hidden = await send(insider.client, spec, real);
        expect(hidden.status(), "member outside a private channel").toBe(404);
        expect(await errorWithoutRequestId(hidden)).toEqual(expected);
        const guest = await signedInUser("guest");
        await seedMember(victim.organizationId, victim.workspaceId, guest.userId, "guest");
        const preview = await send(guest.client, spec, { ...real, ...victimPublic });
        expect(preview.status(), "guest outside a public channel").toBe(404);
        expect(await errorWithoutRequestId(preview)).toEqual(expected);
      }

      if (spec.scope === "workspace" || spec.scope === "conversation") {
        // Same organization, not in the workspace: still 404 (claim aside,
        // which an organization member who is not an owner also cannot see).
        const colleague = await signedInUser("colleague");
        await seedOrganizationMember(victim.organizationId, colleague.userId, "member");
        const response = await send(colleague.client, spec, real);
        expect(response.status(), "same organization, other workspace").toBe(404);
        expect(await errorWithoutRequestId(response)).toEqual(expected);
      }
    });
  }
});

test.describe("tenancy API", () => {
  test("GET /me lists the caller's organizations and workspaces", async () => {
    const user = await signedInUser("me");
    const tenant = await createTenant(user.client, { name: "Mine", workspaceName: "Design Team" });
    const me = await (await user.client.get("/api/v1/me")).json();
    expect(me.data.organizations).toEqual([
      expect.objectContaining({ id: tenant.organizationId, role: "owner", slug: tenant.slug }),
    ]);
    expect(me.data.workspaces).toEqual([
      expect.objectContaining({ id: tenant.workspaceId, role: "owner", slug: "design-team" }),
    ]);
  });

  test("slugs: reserved words are rejected, a taken slug is NAME_TAKEN, availability is reported", async () => {
    const user = await signedInUser("slugs");
    for (const slug of ["api", "w", "settings", "admin", "auth", "sign-in", "sign-up"]) {
      const response = await user.client.post("/api/v1/organizations", {
        data: { name: "Reserved", slug, workspaceName: "General" },
      });
      expect(response.status(), slug).toBe(422);
      expect((await response.json()).error.details.fields).toHaveProperty("slug");
    }
    const tenant = await createTenant(user.client);
    const taken = await user.client.post("/api/v1/organizations", {
      data: { name: "Again", slug: tenant.slug, workspaceName: "General" },
    });
    expect(taken.status()).toBe(409);
    expect((await taken.json()).error.code).toBe("NAME_TAKEN");
    const availability = async (slug: string) =>
      (await (await user.client.get(`/api/v1/organizations/slug-availability?slug=${slug}`)).json())
        .data;
    expect(await availability(tenant.slug)).toMatchObject({ available: false });
    expect(await availability("api")).toMatchObject({ available: false });
    expect(await availability(uniqueSlug())).toMatchObject({ available: true });
  });

  test("scope comes from the path: body properties naming another tenant are rejected", async () => {
    const user = await signedInUser("scope");
    const tenant = await createTenant(user.client);
    for (const extra of [{ workspaceId: NONEXISTENT }, { organizationId: NONEXISTENT }]) {
      const response = await user.client.patch(`/api/v1/workspaces/${tenant.workspaceId}`, {
        data: { name: "Renamed", ...extra },
      });
      expect(response.status()).toBe(422);
    }
  });

  test("an admin gets 403 for every escalation (M2 criterion 4); an owner may promote", async () => {
    const owner = await signedInUser("crit4-owner");
    const tenant = await createTenant(owner.client);
    const admin = await signedInUser("crit4-admin");
    const otherAdmin = await signedInUser("crit4-admin2");
    const member = await signedInUser("crit4-member");
    await seedMember(tenant.organizationId, tenant.workspaceId, admin.userId, "admin");
    await seedMember(tenant.organizationId, tenant.workspaceId, otherAdmin.userId, "admin");
    await seedMember(tenant.organizationId, tenant.workspaceId, member.userId, "member");
    const base = `/api/v1/workspaces/${tenant.workspaceId}/members`;
    const cases: [string, string, string | null][] = [
      ["change their own role", admin.userId, "owner"],
      ["promote a member to admin", member.userId, "admin"],
      ["promote a member to owner", member.userId, "owner"],
      ["change an owner", owner.userId, "member"],
      ["change another admin", otherAdmin.userId, "member"],
      ["remove an owner", owner.userId, null],
      ["remove another admin", otherAdmin.userId, null],
    ];
    for (const [label, target, role] of cases) {
      const response =
        role === null
          ? await admin.client.delete(`${base}/${target}`)
          : await admin.client.patch(`${base}/${target}`, { data: { role } });
      expect(response.status(), label).toBe(403);
      expect((await response.json()).error.code, label).toBe("FORBIDDEN");
    }
    const promoted = await owner.client.patch(`${base}/${member.userId}`, {
      data: { role: "admin" },
    });
    expect(promoted.status()).toBe(200);
    expect((await promoted.json()).data).toMatchObject({ role: "admin" });
  });

  test("the sole owner cannot leave or demote themselves: 409 LAST_OWNER", async () => {
    const owner = await signedInUser("sole");
    const tenant = await createTenant(owner.client);
    const leave = await owner.client.post(`/api/v1/workspaces/${tenant.workspaceId}/leave`, {
      data: {},
    });
    expect(leave.status()).toBe(409);
    expect((await leave.json()).error.code).toBe("LAST_OWNER");
    const demote = await owner.client.patch(
      `/api/v1/workspaces/${tenant.workspaceId}/members/${owner.userId}`,
      { data: { role: "member" } },
    );
    expect(demote.status()).toBe(409);
  });

  test("a removed member's already-open browser gets 404 on its next request", async ({
    browser,
  }) => {
    const owner = await signedInUser("rm-owner");
    const tenant = await createTenant(owner.client);
    const context = await browser.newContext({
      extraHTTPHeaders: { "X-Forwarded-For": uniqueIp(), Origin: MAIN_URL },
    });
    const account = newAccount("rm-member");
    expect((await signUp(context.request, account)).status()).toBe(200);
    const memberId = (await (await context.request.get("/api/v1/me")).json()).data.user
      .id as string;
    await seedMember(tenant.organizationId, tenant.workspaceId, memberId, "member");
    const workspaceUrl = `/api/v1/workspaces/${tenant.workspaceId}`;
    expect((await context.request.get(workspaceUrl)).status()).toBe(200);
    expect((await context.request.get(`${workspaceUrl}/members`)).status()).toBe(200);

    const removed = await owner.client.delete(`${workspaceUrl}/members/${memberId}`);
    expect(removed.status()).toBe(204);
    expect((await context.request.get(workspaceUrl)).status()).toBe(404);
    expect((await context.request.get(`${workspaceUrl}/members`)).status()).toBe(404);
    await context.close();
  });

  test("audit log: role change and removal are recorded, newest first, with IDs only", async () => {
    const owner = await signedInUser("audit-owner");
    const tenant = await createTenant(owner.client);
    const member = await signedInUser("audit-member");
    await seedMember(tenant.organizationId, tenant.workspaceId, member.userId, "member");
    const base = `/api/v1/workspaces/${tenant.workspaceId}`;
    await owner.client.patch(`${base}/members/${member.userId}`, { data: { role: "guest" } });
    await owner.client.delete(`${base}/members/${member.userId}`);
    const page = await (await owner.client.get(`${base}/audit-log?limit=2`)).json();
    expect(page.data.map((e: { action: string }) => e.action)).toEqual([
      "workspace.member.removed",
      "workspace.member.role_changed",
    ]);
    expect(page.data[1]).toMatchObject({
      actorId: owner.userId,
      targetType: "user",
      targetId: member.userId,
      metadata: { from: "member", to: "guest" },
    });
    expect(JSON.stringify(page)).not.toContain(member.account.email);
    expect(page.page.nextCursor).not.toBeNull();
    const next = await (
      await owner.client.get(`${base}/audit-log?limit=2&cursor=${page.page.nextCursor}`)
    ).json();
    expect(next.data.map((e: { action: string }) => e.action)).toEqual(["workspace.created"]);
    // Members cannot read it.
    const memberTwo = await signedInUser("audit-member2");
    await seedMember(tenant.organizationId, tenant.workspaceId, memberTwo.userId, "member");
    expect((await memberTwo.client.get(`${base}/audit-log`)).status()).toBe(403);
  });
});
