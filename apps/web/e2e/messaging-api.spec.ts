import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createTenant, signedInUser } from "./support/clients";
import { countMessages, seedMember } from "./support/db";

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

  test("burst: 200 simultaneous sends to one conversation answer only 201, 200 or 503, every 503 succeeds on retry with the same clientMessageId, and exactly 200 rows exist", async () => {
    test.setTimeout(180_000);
    // The `message` class allows 20 sends per 10 s per user, so the burst
    // comes from 20 members sending 10 each, all 200 requests at one instant.
    const SENDERS = 20;
    const EACH = 10;
    const owner = await signedInUser("burst-owner");
    const tenant = await createTenant(owner.client);
    const senders = [];
    for (let batch = 0; batch < SENDERS; batch += 4) {
      senders.push(
        ...(await Promise.all(
          Array.from({ length: 4 }, (_, index) => signedInUser(`burst-${batch + index}`)),
        )),
      );
    }
    for (const sender of senders) {
      await seedMember(tenant.organizationId, tenant.workspaceId, sender.userId, "member");
    }
    const created = await owner.client.post(`/api/v1/workspaces/${tenant.workspaceId}/channels`, {
      data: { name: "burst", visibility: "private" },
    });
    expect(created.status()).toBe(201);
    const channelId = ((await created.json()) as { data: { id: string } }).data.id;
    const added = await owner.client.post(`/api/v1/conversations/${channelId}/members`, {
      data: { userIds: senders.map((sender) => sender.userId) },
    });
    expect(added.status()).toBe(200);

    interface Attempt {
      sender: (typeof senders)[number];
      clientMessageId: string;
      body: string;
    }
    const attempts: Attempt[] = senders.flatMap((sender, index) =>
      Array.from({ length: EACH }, (_, n) => ({
        sender,
        clientMessageId: randomUUID(),
        body: `burst sender ${index} message ${n}`,
      })),
    );
    const send = (attempt: Attempt) =>
      attempt.sender.client.post(`/api/v1/conversations/${channelId}/messages`, {
        data: { clientMessageId: attempt.clientMessageId, body: attempt.body },
      });

    const started = Date.now();
    const first = await Promise.all(attempts.map(send));
    const burstMs = Date.now() - started;
    const statuses = first.map((response) => response.status());
    const count = (status: number) => statuses.filter((value) => value === status).length;
    expect(statuses.filter((status) => ![201, 200, 503].includes(status))).toEqual([]);
    for (const response of first) {
      if (response.status() !== 503) continue;
      expect(response.headers()["retry-after"]).toBe("1");
      expect((await response.json()).error.code).toBe("UNAVAILABLE");
    }

    // Every refused send is repeated with the same clientMessageId until it
    // is accepted; a refusal did no work, so none can be a duplicate.
    let pending = attempts.filter((_, index) => statuses[index] === 503);
    let retryRounds = 0;
    const retryStatuses: number[] = [];
    while (pending.length > 0) {
      retryRounds += 1;
      expect(retryRounds).toBeLessThanOrEqual(20);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const responses = await Promise.all(pending.map(send));
      const next: Attempt[] = [];
      responses.forEach((response, index) => {
        retryStatuses.push(response.status());
        expect([201, 200, 503]).toContain(response.status());
        const attempt = pending[index];
        if (response.status() === 503 && attempt !== undefined) next.push(attempt);
      });
      pending = next;
    }

    expect(await countMessages(channelId)).toBe(SENDERS * EACH);
    const sync = await owner.client.get(`/api/v1/conversations/${channelId}/sync?after=0`);
    expect((await sync.json()).lastSequence).toBe(SENDERS * EACH);
    console.log(
      `BURST_RESULT ${JSON.stringify({
        requests: attempts.length,
        burstMs,
        first: { 201: count(201), 200: count(200), 503: count(503), 500: count(500) },
        retryRounds,
        retries: retryStatuses.length,
        rows: SENDERS * EACH,
      })}`,
    );
  });
});

test.describe("characters the database cannot hold", () => {
  test("a NUL character in a body or a query string is refused with 400, never a 500", async () => {
    const owner = await signedInUser("nul");
    const tenant = await createTenant(owner.client);
    const listed = (await (
      await owner.client.get(`/api/v1/workspaces/${tenant.workspaceId}/conversations`)
    ).json()) as { data: { conversation: { id: string } }[] };
    const general = listed.data[0]?.conversation.id ?? "";
    const nul = String.fromCharCode(0);

    const sent = await owner.client.post(`/api/v1/conversations/${general}/messages`, {
      data: { clientMessageId: randomUUID(), body: `before${nul}after` },
    });
    expect(sent.status()).toBe(400);
    expect(((await sent.json()) as { error: { code: string } }).error.code).toBe("BAD_REQUEST");
    expect(await countMessages(general)).toBe(0);

    const topic = await owner.client.patch(`/api/v1/conversations/${general}`, {
      data: { topic: `a${nul}b` },
    });
    expect(topic.status()).toBe(400);

    const searched = await owner.client.get(
      `/api/v1/workspaces/${tenant.workspaceId}/channels?query=gen%00`,
    );
    expect(searched.status()).toBe(400);
  });
});
