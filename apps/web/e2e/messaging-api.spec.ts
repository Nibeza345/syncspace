import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createTenant, signedInUser } from "./support/clients";
import { seedMember } from "./support/db";

/**
 * Messaging over HTTP (API.md §4.5, §4.6): status codes, the error envelope,
 * `no-store`, and the `message` rate class. Ordering, sync and read state
 * under concurrency are covered against PostgreSQL in
 * packages/testing/test/messaging-services.int.test.ts.
 */

async function generalOf(
  client: Awaited<ReturnType<typeof signedInUser>>["client"],
  workspaceId: string,
) {
  const response = await client.get(`/api/v1/workspaces/${workspaceId}/conversations`);
  expect(response.status()).toBe(200);
  const { data } = (await response.json()) as {
    data: { conversation: { id: string; isDefault: boolean } }[];
  };
  const general = data.find((summary) => summary.conversation.isDefault);
  if (general === undefined) throw new Error("no default channel");
  return general.conversation.id;
}

test.describe("messaging API", () => {
  test("send returns 201, a repeated clientMessageId 200 with the original; sync and read follow", async () => {
    const owner = await signedInUser("msg-owner");
    const tenant = await createTenant(owner.client);
    const general = await generalOf(owner.client, tenant.workspaceId);
    const clientMessageId = randomUUID();
    const first = await owner.client.post(`/api/v1/conversations/${general}/messages`, {
      data: { clientMessageId, body: "  Ship it  " },
    });
    expect(first.status()).toBe(201);
    expect(first.headers()["cache-control"]).toBe("private, no-store");
    const created = (await first.json()).data;
    expect(created).toMatchObject({ body: "Ship it", sequence: 1, updatedSequence: 1 });
    const again = await owner.client.post(`/api/v1/conversations/${general}/messages`, {
      data: { clientMessageId, body: "Ship it twice" },
    });
    expect(again.status()).toBe(200);
    expect((await again.json()).data).toEqual(created);

    const edited = await owner.client.patch(
      `/api/v1/conversations/${general}/messages/${created.id}`,
      { data: { body: "Ship it tomorrow" } },
    );
    expect(edited.status()).toBe(200);
    expect((await edited.json()).data).toMatchObject({ updatedSequence: 2 });

    const sync = await owner.client.get(`/api/v1/conversations/${general}/sync?after=1`);
    expect(await sync.json()).toMatchObject({
      data: [{ id: created.id, body: "Ship it tomorrow" }],
      lastSequence: 2,
      hasMore: false,
    });
    const history = await owner.client.get(`/api/v1/conversations/${general}/messages?limit=10`);
    expect(await history.json()).toMatchObject({ page: { hasMore: false }, lastSequence: 2 });

    const read = await owner.client.post(`/api/v1/conversations/${general}/read`, {
      data: { sequence: 1 },
    });
    expect(read.status()).toBe(200);
    expect((await read.json()).data).toEqual({
      lastReadSequence: 1,
      unreadCount: 0,
      mentionCount: 0,
    });

    const deleted = await owner.client.delete(
      `/api/v1/conversations/${general}/messages/${created.id}`,
    );
    expect(deleted.status()).toBe(200);
    expect((await deleted.json()).data).toMatchObject({ body: "", updatedSequence: 3 });
  });

  test("channels and DMs: 201 then 200 for the same DM; LAST_MEMBER and DEFAULT_CHANNEL are 409", async () => {
    const owner = await signedInUser("chan-owner");
    const tenant = await createTenant(owner.client);
    const member = await signedInUser("chan-member");
    await seedMember(tenant.organizationId, tenant.workspaceId, member.userId, "member");

    const dms = `/api/v1/workspaces/${tenant.workspaceId}/dms`;
    const dm = await owner.client.post(dms, { data: { userIds: [member.userId] } });
    expect(dm.status()).toBe(201);
    const same = await member.client.post(dms, { data: { userIds: [owner.userId] } });
    expect(same.status()).toBe(200);
    expect((await same.json()).data.id).toBe((await dm.json()).data.id);

    const channel = await owner.client.post(`/api/v1/workspaces/${tenant.workspaceId}/channels`, {
      data: { name: "solo", visibility: "private" },
    });
    expect(channel.status()).toBe(201);
    const channelId = (await channel.json()).data.id;
    const leave = await owner.client.post(`/api/v1/conversations/${channelId}/leave`);
    expect(leave.status()).toBe(409);
    expect((await leave.json()).error.code).toBe("LAST_MEMBER");

    const general = await generalOf(owner.client, tenant.workspaceId);
    const archive = await owner.client.post(`/api/v1/conversations/${general}/archive`);
    expect(archive.status()).toBe(409);
    expect((await archive.json()).error.code).toBe("DEFAULT_CHANNEL");

    const taken = await owner.client.post(`/api/v1/workspaces/${tenant.workspaceId}/channels`, {
      data: { name: "SOLO", visibility: "public" },
    });
    expect(taken.status()).toBe(422); // names are lowercase
    const duplicate = await owner.client.post(`/api/v1/workspaces/${tenant.workspaceId}/channels`, {
      data: { name: "solo", visibility: "public" },
    });
    expect(duplicate.status()).toBe(409);
    expect((await duplicate.json()).error.code).toBe("NAME_TAKEN");
  });

  test("more than 20 sends in 10 seconds are rate limited (message class)", async () => {
    const owner = await signedInUser("msg-rate");
    const tenant = await createTenant(owner.client);
    const general = await generalOf(owner.client, tenant.workspaceId);
    // A fresh user has an empty previous window, so a concurrent burst is
    // counted exactly: 20 pass and the 21st is refused.
    const responses = await Promise.all(
      Array.from({ length: 21 }, (_, i) =>
        owner.client.post(`/api/v1/conversations/${general}/messages`, {
          data: { clientMessageId: randomUUID(), body: `burst ${i}` },
        }),
      ),
    );
    const statuses = responses.map((response) => response.status()).sort();
    expect(statuses.filter((status) => status === 201)).toHaveLength(20);
    expect(statuses.filter((status) => status === 429)).toHaveLength(1);
    const limited = responses.find((response) => response.status() === 429);
    if (limited === undefined) throw new Error("no rate-limited response");
    expect((await limited.json()).error.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers()["retry-after"])).toBeGreaterThan(0);
  });
});
