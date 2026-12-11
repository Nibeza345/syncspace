import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createTenant, signedInUser, uniqueIp } from "./support/clients";
import { expireInvitation, seedMember } from "./support/db";

/** Creates an invitation as `client`; returns its ID and the credential from the link. */
async function invite(
  client: Awaited<ReturnType<typeof signedInUser>>["client"],
  workspaceId: string,
  body: Record<string, unknown> = { role: "member" },
) {
  const response = await client.post(`/api/v1/workspaces/${workspaceId}/invitations`, {
    data: body,
  });
  expect(response.status()).toBe(201);
  const { data } = await response.json();
  return { id: data.invitation.id as string, credential: (data.url as string).split("#")[1] ?? "" };
}

/** The raw body with the request ID blanked, for byte comparison. */
async function bodyWithoutRequestId(response: { text(): Promise<string> }): Promise<string> {
  return (await response.text()).replace(/"requestId":"[^"]+"/, '"requestId":""');
}

test.describe("invitations API (API.md §4.4)", () => {
  test("invalid credentials of every kind give byte-identical 410 bodies (M2 criterion 6)", async () => {
    const owner = await signedInUser("inv410-owner");
    const tenant = await createTenant(owner.client);
    const expired = await invite(owner.client, tenant.workspaceId);
    await expireInvitation(expired.id);
    const revoked = await invite(owner.client, tenant.workspaceId);
    expect(
      (
        await owner.client.delete(
          `/api/v1/workspaces/${tenant.workspaceId}/invitations/${revoked.id}`,
        )
      ).status(),
    ).toBe(204);
    const exhausted = await invite(owner.client, tenant.workspaceId);
    const taker = await signedInUser("inv410-taker");
    expect(
      (
        await taker.client.post("/api/v1/invitations/accept", {
          data: { token: exhausted.credential },
        })
      ).status(),
    ).toBe(200);

    const otherOwner = await signedInUser("inv410-doomed");
    const doomed = await createTenant(otherOwner.client);
    const deleted = await invite(otherOwner.client, doomed.workspaceId);
    expect(
      (await otherOwner.client.delete(`/api/v1/workspaces/${doomed.workspaceId}`)).status(),
    ).toBe(204);

    const credentials = {
      expired: expired.credential,
      revoked: revoked.credential,
      exhausted: exhausted.credential,
      malformed: "not-a-credential",
      random: randomBytes(32).toString("base64url"),
      deletedWorkspace: deleted.credential,
    };
    const bodies = new Set<string>();
    for (const [label, token] of Object.entries(credentials)) {
      for (const path of ["/api/v1/invitations/preview", "/api/v1/invitations/accept"]) {
        // A fresh user (and IP) per request, so no rate-limit window is involved.
        const visitor = await signedInUser("inv410-visitor");
        const response = await visitor.client.post(path, { data: { token } });
        expect(response.status(), `${label} ${path}`).toBe(410);
        bodies.add(await bodyWithoutRequestId(response));
      }
    }
    expect(bodies.size).toBe(1);
    expect([...bodies][0]).toBe(
      '{"error":{"code":"INVITATION_INVALID","message":"This invitation link is not valid. Ask the person who invited you for a new one.","requestId":""}}',
    );
  });

  test("guest invitations need channels; uses and expiry are bounded", async () => {
    const owner = await signedInUser("inv-guest");
    const tenant = await createTenant(owner.client);
    const url = `/api/v1/workspaces/${tenant.workspaceId}/invitations`;
    const guest = await owner.client.post(url, { data: { role: "guest" } });
    expect(guest.status()).toBe(422);
    expect((await guest.json()).error.details.fields.channelIds).toMatch(/at least one channel/);
    for (const body of [
      { role: "admin" },
      { role: "member", maxUses: 0 },
      { role: "member", maxUses: 101 },
      { role: "member", expiresInHours: 0 },
      { role: "member", expiresInHours: 721 },
      { role: "member", channelIds: [] },
      { role: "guest", channelIds: [] },
      { role: "guest", channelIds: ["0193a5b2-7c1e-7a10-9f6b-0000deadbeef"] },
    ]) {
      expect((await owner.client.post(url, { data: body })).status(), JSON.stringify(body)).toBe(
        422,
      );
    }
    const created = await owner.client.post(url, {
      data: { role: "member", maxUses: 5, expiresInHours: 24 },
    });
    const { data } = await created.json();
    expect(data.invitation).toMatchObject({
      role: "member",
      maxUses: 5,
      useCount: 0,
      status: "active",
      channelIds: [],
    });
  });

  test("members get 403 on create, list and revoke; the link appears only in the create response", async () => {
    const owner = await signedInUser("inv-perm-owner");
    const tenant = await createTenant(owner.client);
    const member = await signedInUser("inv-perm-member");
    await seedMember(tenant.organizationId, tenant.workspaceId, member.userId, "member");
    const created = await invite(owner.client, tenant.workspaceId);
    const base = `/api/v1/workspaces/${tenant.workspaceId}/invitations`;
    expect((await member.client.post(base, { data: { role: "member" } })).status()).toBe(403);
    expect((await member.client.get(base)).status()).toBe(403);
    expect((await member.client.delete(`${base}/${created.id}`)).status()).toBe(403);

    const list = await owner.client.get(base);
    expect(list.status()).toBe(200);
    const text = await list.text();
    expect(text).not.toContain(created.credential);
    expect(text).not.toMatch(/hash|token|url/i);
    const preview = await (
      await signedInUser("inv-perm-visitor")
    ).client.post("/api/v1/invitations/preview", {
      data: { token: created.credential },
    });
    expect(await preview.text()).not.toContain(created.credential);
  });

  test("revoking keeps people who already joined (M2 criterion 9 part)", async () => {
    const owner = await signedInUser("inv-rev-owner");
    const tenant = await createTenant(owner.client);
    const created = await invite(owner.client, tenant.workspaceId, { role: "member", maxUses: 3 });
    const joiner = await signedInUser("inv-rev-joiner");
    expect(
      (
        await joiner.client.post("/api/v1/invitations/accept", {
          data: { token: created.credential },
        })
      ).status(),
    ).toBe(200);
    const revoke = `/api/v1/workspaces/${tenant.workspaceId}/invitations/${created.id}`;
    expect((await owner.client.delete(revoke)).status()).toBe(204);
    expect((await owner.client.delete(revoke)).status()).toBe(204);
    expect((await joiner.client.get(`/api/v1/workspaces/${tenant.workspaceId}`)).status()).toBe(
      200,
    );
    const audit = await (
      await owner.client.get(`/api/v1/workspaces/${tenant.workspaceId}/audit-log`)
    ).json();
    const actions = audit.data.map((entry: { action: string }) => entry.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "invitation.created",
        "invitation.accepted",
        "workspace.member.joined",
        "invitation.revoked",
      ]),
    );
    expect(actions.filter((a: string) => a === "invitation.revoked")).toHaveLength(1);
  });

  test("preview and accept are limited per IP (invite class, 10 a minute)", async () => {
    const ip = uniqueIp();
    // Eleven different users (each signed up from its own IP) previewing from
    // one IP: only the per-IP window can be exhausted. The accounts are made
    // first so the previews run back to back; the limiter is a two-window
    // weighted counter (API §6), which is only exact within a short span.
    const users = [];
    for (let i = 0; i < 11; i += 1) users.push(await signedInUser("inv-rate"));
    const statuses: number[] = [];
    for (const user of users) {
      const response = await user.client.post("/api/v1/invitations/preview", {
        headers: { "X-Forwarded-For": ip },
        data: { token: randomBytes(32).toString("base64url") },
      });
      statuses.push(response.status());
    }
    expect(statuses.slice(0, 10).every((s) => s === 410)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

test.describe("guest invitations (FR-014)", () => {
  test("a guest joins only the granted channels and cannot see others", async () => {
    const owner = await signedInUser("guest-owner");
    const tenant = await createTenant(owner.client);
    const channel = async (name: string, visibility: "public" | "private") =>
      (
        await (
          await owner.client.post(`/api/v1/workspaces/${tenant.workspaceId}/channels`, {
            data: { name, visibility },
          })
        ).json()
      ).data.id as string;
    const granted = await channel("for-guests", "private");
    const open = await channel("everyone", "public");
    const { credential } = await invite(owner.client, tenant.workspaceId, {
      role: "guest",
      channelIds: [granted],
    });
    const listed = await owner.client.get(`/api/v1/workspaces/${tenant.workspaceId}/invitations`);
    expect((await listed.json()).data[0]).toMatchObject({ role: "guest", channelIds: [granted] });

    const guest = await signedInUser("guest-joiner");
    const accepted = await guest.client.post("/api/v1/invitations/accept", {
      data: { token: credential },
    });
    expect(accepted.status()).toBe(200);
    const mine = await guest.client.get(`/api/v1/workspaces/${tenant.workspaceId}/conversations`);
    expect(mine.status()).toBe(200);
    expect(
      (await mine.json()).data.map((s: { conversation: { id: string } }) => s.conversation.id),
    ).toEqual([granted]);
    expect((await guest.client.get(`/api/v1/conversations/${open}`)).status()).toBe(404);
    expect(
      (await guest.client.get(`/api/v1/workspaces/${tenant.workspaceId}/channels`)).status(),
    ).toBe(403);
    const sent = await guest.client.post(`/api/v1/conversations/${granted}/messages`, {
      data: { clientMessageId: "0193a5b2-7c1e-7a10-9f6b-00000000c0de", body: "Hello from a guest" },
    });
    expect(sent.status()).toBe(201);
  });
});
