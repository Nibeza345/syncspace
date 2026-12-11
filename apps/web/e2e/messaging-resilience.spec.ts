import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
  type GatewayProcess,
  getFreePort,
  getTestEnv,
  startTcpProxy,
  type TcpProxy,
} from "@syncspace/testing";
import { uniqueIp } from "./support/clients";
import { countMessages } from "./support/db";
import {
  bodyTexts,
  composer,
  createTeam,
  messages,
  type Person,
  say,
  sendAs,
  type Team,
} from "./support/messaging";
import { startRealtimeGateway, startWebServer, type WebServer } from "./support/server";

/**
 * Outages. These tests take the gateway away, so they run against a web
 * server and a gateway of their own (same database and Redis as the rest):
 * the gateway's sweep runs every second instead of every minute, and its
 * Redis connection goes through a proxy the test can cut.
 */

const SWEEP_MS = 1000;

test.describe.configure({ mode: "serial" });

let web: WebServer;
let gateway: GatewayProcess;
let redisProxy: TcpProxy;
let databaseUrl: string;
/** This file's web origin: the only one its gateway accepts upgrades from. */
let ownOrigin: string;

function startOwnGateway(ports?: { private: number; public: number }): Promise<GatewayProcess> {
  return startRealtimeGateway(databaseUrl, {
    appOrigin: ownOrigin,
    redisUrl: redisProxy.url,
    env: { REALTIME_SWEEP_INTERVAL_MS: String(SWEEP_MS) },
    logFile: "realtime-resilience.log",
    ...(ports === undefined ? {} : { ports }),
  });
}

test.beforeAll(async () => {
  const url = process.env.E2E_DATABASE_URL;
  if (url === undefined) throw new Error("E2E_DATABASE_URL is not set (global setup)");
  databaseUrl = url;
  const port = await getFreePort();
  ownOrigin = `http://127.0.0.1:${port}`;
  redisProxy = await startTcpProxy(getTestEnv().redisUrl);
  gateway = await startOwnGateway();
  web = await startWebServer({
    databaseUrl,
    trustProxy: true,
    port,
    realtimeUrl: gateway.wsUrl,
    logFile: "resilience.log",
  });
});

test.afterAll(async () => {
  await web?.stop();
  await gateway?.stop();
  await redisProxy?.close();
});

/** A browser on this file's web server, signed in as `person`. */
async function ownSeat(
  browser: Browser,
  person: Person,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    baseURL: web.url,
    extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
  });
  const response = await context.request.post("/api/auth/sign-in/email", {
    headers: { Origin: web.url },
    data: { email: person.account.email, password: person.account.password },
  });
  expect(response.status()).toBe(200);
  return { context, page: await context.newPage() };
}

const status = (page: Page) => page.getByTestId("connection-status");

async function open(page: Page, team: Team): Promise<void> {
  await page.goto(`/w/${team.tenant.workspaceId}/c/${team.channelId}`);
  await expect(page.getByTestId("message-list")).toHaveAttribute("aria-busy", "false");
  await expect(status(page)).toHaveAttribute("data-status", "online");
}

function recordRequests(page: Page): string[] {
  const requests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    requests.push(`${request.method()} ${url.pathname}${url.search}`);
  });
  return requests;
}

function recordFrames(page: Page): { t: string; seq?: number }[] {
  const frames: { t: string; seq?: number }[] = [];
  page.on("websocket", (socket) => {
    socket.on("framereceived", (frame) => {
      try {
        frames.push(JSON.parse(String(frame.payload)) as { t: string; seq?: number });
      } catch {
        // Not a protocol frame.
      }
    });
  });
  return frames;
}

test("a publish that never reaches the gateway: the other browser shows the message within one sweep, through the head hint and the HTTP sync", async ({
  browser,
}) => {
  const team = await createTeam(1, { label: "lost" });
  const b = await ownSeat(browser, team.members[0]!);
  const frames = recordFrames(b.page);
  await sendAs(team.owner.client, team.channelId, "delivered live");
  await open(b.page, team);
  await expect(messages(b.page)).toHaveCount(1);
  const requests = recordRequests(b.page);

  // The gateway loses Redis for the moment of the publish: the web server
  // stores the message and publishes it, and nobody is listening.
  redisProxy.sever();
  const lost = await sendAs(team.owner.client, team.channelId, "published to nobody");
  const stored = Date.now();
  redisProxy.restore();

  await expect(messages(b.page)).toHaveCount(2, { timeout: SWEEP_MS + 2500 });
  const shownAfter = Date.now() - stored;
  expect(shownAfter).toBeLessThan(SWEEP_MS + 2500);
  expect(await bodyTexts(b.page)).toEqual(["delivered live", "published to nobody"]);

  // How it got there: a head hint from the sweep, then the sync endpoint;
  // the event itself never came.
  expect(frames.some((frame) => frame.t === "conversation.head")).toBe(true);
  expect(
    frames.some((frame) => frame.t === "message.created" && frame.seq === lost.updatedSequence),
  ).toBe(false);
  expect(requests).toContain(`GET /api/v1/conversations/${team.channelId}/sync?after=1`);
  test.info().annotations.push({
    type: "measurement",
    description: `shown ${shownAfter} ms after the send returned (sweep every ${SWEEP_MS} ms)`,
  });

  // Live delivery works again once the gateway has Redis back.
  await expect
    .poll(
      async () => {
        await sendAs(team.owner.client, team.channelId, "probe");
        const count = await messages(b.page).count();
        const stored = await countMessages(team.channelId);
        return stored - count;
      },
      { timeout: 20_000, intervals: [1500] },
    )
    .toBe(0);
  const all = await bodyTexts(b.page);
  expect(new Set(all.slice(0, 2))).toEqual(new Set(["delivered live", "published to nobody"]));
  expect(all.length).toBe(await countMessages(team.channelId));
  await b.context.close();
});

test("the gateway is killed and started again mid-conversation: the client reconnects, resyncs and loses nothing; a message sent during the outage is delivered once", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const team = await createTeam(1, { label: "outage" });
  const a = await ownSeat(browser, team.owner);
  const b = await ownSeat(browser, team.members[0]!);
  await open(a.page, team);
  await open(b.page, team);
  await say(a.page, "before the outage");
  await expect(messages(b.page)).toHaveCount(1);
  const requests = recordRequests(b.page);

  // No drain, no goodbye: the process is gone.
  const ports = gateway.ports;
  gateway.process.kill();
  for (const page of [a.page, b.page]) {
    await expect(status(page)).toHaveAttribute("data-status", "reconnecting", { timeout: 15_000 });
    await expect(status(page)).toContainText(/reconnecting/i);
  }

  // Sending still works over HTTP; nothing can be delivered live.
  await say(a.page, "sent during the outage");
  await expect(a.page.getByTestId("pending-message")).toHaveCount(0);
  await expect(messages(a.page)).toHaveCount(2);
  await sendAs(team.members[0]!.client, team.channelId, "also during the outage, by API");
  await say(a.page, "and a third one");
  const expected = [
    "before the outage",
    "sent during the outage",
    "also during the outage, by API",
    "and a third one",
  ];
  // The answer to that send carries a sequence two ahead of what this
  // browser holds, which is a gap: it asks the sync endpoint and has the
  // other person's message too, in its place. The idle browser has no such
  // signal and waits for the gateway.
  await expect.poll(() => bodyTexts(a.page), { timeout: 10_000 }).toEqual(expected);
  expect(await bodyTexts(b.page)).toEqual(["before the outage"]);

  gateway = await startOwnGateway(ports);
  for (const page of [a.page, b.page]) {
    await expect(status(page)).toHaveAttribute("data-status", "online", { timeout: 60_000 });
    await expect.poll(() => bodyTexts(page), { timeout: 10_000 }).toEqual(expected);
    await expect(page.getByTestId("pending-message")).toHaveCount(0);
  }
  expect(await countMessages(team.channelId)).toBe(4);
  // The catch-up was a sync from where each browser was.
  expect(requests).toContain(`GET /api/v1/conversations/${team.channelId}/sync?after=1`);

  // And the conversation carries on, live, in both directions.
  await say(b.page, "back together");
  for (const page of [a.page, b.page]) {
    await expect.poll(() => bodyTexts(page)).toEqual([...expected, "back together"]);
  }
  await expect(composer(a.page)).toBeEnabled();
  await a.context.close();
  await b.context.close();
});
