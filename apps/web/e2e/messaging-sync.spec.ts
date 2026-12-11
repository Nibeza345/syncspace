import {
  type APIRequestContext,
  type APIResponse,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { closeRedisClient, createRedisClient, waitForRedis } from "@syncspace/bus";
import { getTestEnv } from "@syncspace/testing";
import { countMessages, skipSequences } from "./support/db";
import {
  bodyTexts,
  createTeam,
  messages,
  openConversation,
  seat,
  sendAs,
  waitOnline,
} from "./support/messaging";

/**
 * Catching up: what the client does after being offline, when an event
 * arrives twice, and when it is too far behind to be told what changed
 * (ROADMAP M3 criteria 5, 6 client half, and 7).
 */

/** Repeats a request the rate limiter or the admission queue turned away. */
async function patiently(request: () => Promise<APIResponse>): Promise<APIResponse> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await request();
    if ((response.status() !== 429 && response.status() !== 503) || attempt === 8) return response;
    const wait = Number(response.headers()["retry-after"] ?? "1");
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}

/** The messages as the server holds them, oldest first, as the list shows them. */
async function serverTexts(client: APIRequestContext, conversationId: string): Promise<string[]> {
  const response = await client.get(`/api/v1/conversations/${conversationId}/messages?limit=100`);
  expect(response.status()).toBe(200);
  const { data } = (await response.json()) as {
    data: { sequence: number; body: string; deletedAt: string | null }[];
  };
  return data
    .sort((a, b) => a.sequence - b.sequence)
    .map((message) => (message.deletedAt === null ? message.body : "(deleted)"));
}

/** Every request the page makes from now on, as `METHOD path?query`. */
function recordRequests(page: Page): string[] {
  const requests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    requests.push(`${request.method()} ${url.pathname}${url.search}`);
  });
  return requests;
}

const status = (page: Page) => page.getByTestId("connection-status");

test.describe("after being offline (M3 criterion 5)", () => {
  test("criterion 5: offline while 30 messages are sent, 3 edited and 2 deleted; the exact final state within 5 s of reconnecting, through the sync endpoint", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const team = await createTeam(3, { label: "offline" });
    const [reader, second, third] = team.members as [
      (typeof team.members)[0],
      (typeof team.members)[0],
      (typeof team.members)[0],
    ];
    const before = [];
    for (let n = 1; n <= 6; n += 1) {
      before.push(await sendAs(team.owner.client, team.channelId, `before ${n}`));
    }
    const b = await seat(browser, reader);
    await openConversation(b.page, team, team.channelId);
    await expect(messages(b.page)).toHaveCount(6);
    const requests = recordRequests(b.page);

    await b.context.setOffline(true);
    await expect(status(b.page)).toHaveAttribute("data-status", "offline");
    await expect(status(b.page)).toContainText(/offline/i);

    // 30 messages from two people, interleaved.
    const during = [];
    for (let n = 1; n <= 15; n += 1) {
      during.push(await sendAs(second.client, team.channelId, `second ${n}`));
      during.push(await sendAs(third.client, team.channelId, `third ${n}`));
    }
    // 3 edits: one message from before, two new ones.
    const edits: [APIRequestContext, string, string][] = [
      [team.owner.client, before[1]!.id, "before 2, edited"],
      [second.client, during[0]!.id, "second 1, edited"],
      [third.client, during[29]!.id, "third 15, edited"],
    ];
    for (const [client, id, body] of edits) {
      const edited = await patiently(() =>
        client.patch(`/api/v1/conversations/${team.channelId}/messages/${id}`, { data: { body } }),
      );
      expect(edited.status()).toBe(200);
    }
    // 2 deletions: one message from before, one new one.
    const deletions: [APIRequestContext, string][] = [
      [team.owner.client, before[4]!.id],
      [second.client, during[10]!.id],
    ];
    for (const [client, id] of deletions) {
      const deleted = await patiently(() =>
        client.delete(`/api/v1/conversations/${team.channelId}/messages/${id}`),
      );
      expect(deleted.status()).toBe(200);
    }

    const expected = [
      ...before.map((message) => message.body),
      ...during.map((message) => message.body),
    ];
    expected[1] = "before 2, edited";
    expected[6] = "second 1, edited";
    expected[35] = "third 15, edited";
    expected[4] = "(deleted)";
    expected[16] = "(deleted)";
    expect(await serverTexts(team.owner.client, team.channelId)).toEqual(expected);
    // Nothing reached the page meanwhile.
    expect(await bodyTexts(b.page)).toEqual(before.map((message) => message.body));

    const mark = requests.length;
    await b.context.setOffline(false);
    const back = Date.now();
    await expect
      .poll(() => bodyTexts(b.page), { timeout: 5000, intervals: [50, 100, 100, 200] })
      .toEqual(expected);
    expect(Date.now() - back).toBeLessThan(5000);
    await expect(b.page.getByTestId("edited-mark")).toHaveCount(3);
    await expect(b.page.getByTestId("tombstone")).toHaveCount(2);
    await waitOnline(b.page);

    // By the network log: the sync endpoint from the last applied sequence,
    // and no reload of the history.
    const after = requests.slice(mark);
    const base = `/api/v1/conversations/${team.channelId}`;
    expect(after).toContain(`GET ${base}/sync?after=6`);
    expect(after.filter((entry) => entry.startsWith(`GET ${base}/messages`))).toEqual([]);
    expect(after.filter((entry) => entry.startsWith(`GET ${base}/sync`))).toHaveLength(1);

    // The stream goes on from there.
    await sendAs(third.client, team.channelId, "and one more, live");
    await expect(messages(b.page)).toHaveCount(37);
    expect(await bodyTexts(b.page)).toEqual([...expected, "and one more, live"]);
    await b.context.close();
  });
});

test.describe("coming back to the tab", () => {
  test("returning to the tab asks the sync endpoint what changed, from the last applied sequence", async ({
    browser,
  }) => {
    const team = await createTeam(1, { label: "focus" });
    await sendAs(team.owner.client, team.channelId, "one");
    await sendAs(team.owner.client, team.channelId, "two");
    const b = await seat(browser, team.members[0]!);
    await openConversation(b.page, team, team.channelId);
    await expect(messages(b.page)).toHaveCount(2);
    const requests = recordRequests(b.page);

    await b.page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const sync = `GET /api/v1/conversations/${team.channelId}/sync?after=2`;
    await expect.poll(() => requests.filter((entry) => entry === sync).length).toBe(1);
    // Nothing had changed: the list is as it was.
    expect(await bodyTexts(b.page)).toEqual(["one", "two"]);
    await b.context.close();
  });
});

test.describe("duplicated events (M3 criterion 6, client half)", () => {
  test("criterion 6 (client): an event published again by the republish job is rendered once", async ({
    browser,
  }) => {
    const team = await createTeam(1, { label: "duplicate" });
    const b = await seat(browser, team.members[0]!);
    // Every frame the browser receives on its socket.
    const frames: string[] = [];
    b.page.on("websocket", (socket) => {
      socket.on("framereceived", (frame) => frames.push(String(frame.payload)));
    });
    await openConversation(b.page, team, team.channelId);

    // Listen to what the web server publishes for this conversation.
    const channel = `rt:conv:${team.channelId}`;
    const redisUrl = getTestEnv().redisUrl;
    const listener = createRedisClient({ url: redisUrl, connectionName: "e2e-duplicate-listener" });
    const publisher = createRedisClient({
      url: redisUrl,
      connectionName: "e2e-duplicate-publisher",
    });
    await Promise.all([waitForRedis(listener), waitForRedis(publisher)]);
    const published: string[] = [];
    listener.on("message", (_channel: string, payload: string) => published.push(payload));
    await listener.subscribe(channel);

    try {
      await sendAs(team.owner.client, team.channelId, "first");
      await sendAs(team.owner.client, team.channelId, "second");
      await expect.poll(() => published.length).toBe(2);
      await expect(messages(b.page)).toHaveCount(2);

      // The republish job publishes everything from a sequence on again: the
      // same events, in order, a second and a third time.
      for (let round = 0; round < 2; round += 1) {
        for (const payload of published.slice(0, 2)) await publisher.publish(channel, payload);
      }
      await sendAs(team.owner.client, team.channelId, "third");
      await expect(messages(b.page)).toHaveCount(3);
      // The duplicates did reach the browser...
      const created = (seq: number) =>
        frames.filter((frame) => {
          const parsed = JSON.parse(frame) as { t: string; seq?: number };
          return parsed.t === "message.created" && parsed.seq === seq;
        }).length;
      await expect.poll(() => created(1)).toBe(3);
      await expect.poll(() => created(2)).toBe(3);
      // ...and each message is on screen once.
      expect(await bodyTexts(b.page)).toEqual(["first", "second", "third"]);

      // A late repeat, behind what is applied, changes nothing either.
      await publisher.publish(channel, published[0]!);
      await expect.poll(() => created(1)).toBe(4);
      await b.page.waitForTimeout(300);
      expect(await bodyTexts(b.page)).toEqual(["first", "second", "third"]);
      expect(await countMessages(team.channelId)).toBe(3);
    } finally {
      await closeRedisClient(listener);
      await closeRedisClient(publisher);
    }
    await b.context.close();
  });
});

test.describe("too far behind (M3 criterion 7)", () => {
  test("criterion 7: 2,001 changes behind, the sync answers 409 SYNC_RESET_REQUIRED and the client recovers by loading the latest page", async ({
    browser,
  }) => {
    const team = await createTeam(1, { label: "reset" });
    for (const body of ["one", "two", "three"]) {
      await sendAs(team.owner.client, team.channelId, body);
    }
    const b = await seat(browser, team.members[0]!);
    await openConversation(b.page, team, team.channelId);
    await expect(messages(b.page)).toHaveCount(3);
    const requests = recordRequests(b.page);
    const syncAnswers: { status: number; code: string | undefined }[] = [];
    b.page.on("response", (response) => {
      if (!response.url().includes(`/conversations/${team.channelId}/sync`)) return;
      void response
        .json()
        .then((body: { error?: { code?: string } }) =>
          syncAnswers.push({ status: response.status(), code: body.error?.code }),
        )
        .catch(() => syncAnswers.push({ status: response.status(), code: undefined }));
    });

    await b.context.setOffline(true);
    await expect(status(b.page)).toHaveAttribute("data-status", "offline");
    // 2,001 changes the reader never saw, then one more message.
    await skipSequences(team.channelId, 2001);
    const latest = await sendAs(team.owner.client, team.channelId, "after a long absence");
    expect(latest.updatedSequence).toBe(3 + 2001 + 1);

    const mark = requests.length;
    await b.context.setOffline(false);
    await expect(messages(b.page)).toHaveCount(4);
    expect(await bodyTexts(b.page)).toEqual(["one", "two", "three", "after a long absence"]);
    await waitOnline(b.page);

    const base = `/api/v1/conversations/${team.channelId}`;
    const after = requests.slice(mark);
    expect(after).toContain(`GET ${base}/sync?after=3`);
    await expect.poll(() => syncAnswers).toEqual([{ status: 409, code: "SYNC_RESET_REQUIRED" }]);
    // The recovery: the latest page, once.
    expect(after.filter((entry) => entry.startsWith(`GET ${base}/messages`))).toHaveLength(1);

    // From the reloaded state the stream is followed again, with no further sync.
    await sendAs(team.owner.client, team.channelId, "live again");
    await expect(messages(b.page)).toHaveCount(5);
    expect(await bodyTexts(b.page)).toEqual([
      "one",
      "two",
      "three",
      "after a long absence",
      "live again",
    ]);
    expect(
      requests.slice(mark).filter((entry) => entry.startsWith(`GET ${base}/sync`)),
    ).toHaveLength(1);
    await b.context.close();
  });
});
