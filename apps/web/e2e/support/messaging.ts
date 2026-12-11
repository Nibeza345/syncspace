import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { type Account, browserContext, createTenant, signedInUser, type Tenant } from "./clients";
import { seedMember } from "./db";
import { MAIN_URL } from "./server";

/** Helpers for the messaging client's browser tests. */

export interface Person {
  client: APIRequestContext;
  account: Account;
  userId: string;
}

export interface Team {
  owner: Person;
  members: Person[];
  tenant: Tenant;
  /** A channel every person of the team is in. */
  channelId: string;
  channelName: string;
  generalId: string;
}

export async function conversationsOf(client: APIRequestContext, workspaceId: string) {
  const response = await client.get(`/api/v1/workspaces/${workspaceId}/conversations`);
  expect(response.status()).toBe(200);
  return (
    (await response.json()) as {
      data: {
        conversation: { id: string; isDefault: boolean; name: string | null; lastSequence: number };
        unreadCount: number;
        mentionCount: number;
        lastReadSequence: number;
      }[];
    }
  ).data;
}

/**
 * An organization with one workspace, its owner, `memberCount` more members
 * (workspace role `member`) and a channel that all of them are in.
 */
export async function createTeam(
  memberCount: number,
  options: { label?: string; visibility?: "public" | "private"; workspaceName?: string } = {},
): Promise<Team> {
  const label = options.label ?? "team";
  const owner = await signedInUser(`${label}-owner`);
  const tenant = await createTenant(owner.client, {
    name: "Northwind",
    workspaceName: options.workspaceName ?? "Design",
  });
  const members: Person[] = [];
  // Sign-ups hash passwords: a few at a time.
  for (let batch = 0; batch < memberCount; batch += 4) {
    members.push(
      ...(await Promise.all(
        Array.from({ length: Math.min(4, memberCount - batch) }, (_, index) =>
          signedInUser(`${label}-${batch + index}`),
        ),
      )),
    );
  }
  for (const member of members) {
    await seedMember(tenant.organizationId, tenant.workspaceId, member.userId, "member");
  }
  const channelName = `room-${randomUUID().slice(0, 8)}`;
  const created = await owner.client.post(`/api/v1/workspaces/${tenant.workspaceId}/channels`, {
    data: { name: channelName, visibility: options.visibility ?? "public" },
  });
  expect(created.status()).toBe(201);
  const channelId = ((await created.json()) as { data: { id: string } }).data.id;
  for (let start = 0; start < members.length; start += 50) {
    const added = await owner.client.post(`/api/v1/conversations/${channelId}/members`, {
      data: { userIds: members.slice(start, start + 50).map((member) => member.userId) },
    });
    expect(added.status()).toBe(200);
  }
  const general = (await conversationsOf(owner.client, tenant.workspaceId)).find(
    (summary) => summary.conversation.isDefault,
  );
  if (general === undefined) throw new Error("no default channel");
  // Seeded members did not come through an invitation, which is what puts a
  // new member into the default channel: do that here.
  for (let start = 0; start < members.length; start += 50) {
    const joined = await owner.client.post(
      `/api/v1/conversations/${general.conversation.id}/members`,
      { data: { userIds: members.slice(start, start + 50).map((member) => member.userId) } },
    );
    expect(joined.status()).toBe(200);
  }
  return { owner, members, tenant, channelId, channelName, generalId: general.conversation.id };
}

/** A browser context signed in as `person`, with a client IP of its own. */
export async function contextFor(browser: Browser, person: Person): Promise<BrowserContext> {
  const context = await browserContext(browser);
  const response = await context.request.post("/api/auth/sign-in/email", {
    headers: { Origin: MAIN_URL },
    data: { email: person.account.email, password: person.account.password },
  });
  expect(response.status()).toBe(200);
  return context;
}

export function conversationUrl(team: Pick<Team, "tenant">, conversationId: string): string {
  return `/w/${team.tenant.workspaceId}/c/${conversationId}`;
}

/** Opens a conversation and waits until its messages are on screen and the socket is online. */
export async function openConversation(
  page: Page,
  team: Pick<Team, "tenant">,
  conversationId: string,
): Promise<void> {
  await page.goto(conversationUrl(team, conversationId));
  await expect(page.getByTestId("conversation")).toBeVisible();
  await expect(page.getByTestId("message-list")).toHaveAttribute("aria-busy", "false");
  await waitOnline(page);
}

export async function waitOnline(page: Page): Promise<void> {
  await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "online");
}

export interface SentMessage {
  id: string;
  sequence: number;
  updatedSequence: number;
  body: string;
  clientMessageId: string;
}

/** Sends through the API; throws unless it answers 201 or 200. */
export async function sendAs(
  client: APIRequestContext,
  conversationId: string,
  body: string,
  clientMessageId: string = randomUUID(),
): Promise<SentMessage> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const response = await client.post(`/api/v1/conversations/${conversationId}/messages`, {
      data: { clientMessageId, body },
    });
    if (response.status() === 201 || response.status() === 200) {
      return ((await response.json()) as { data: SentMessage }).data;
    }
    if (response.status() !== 503 && response.status() !== 429) {
      throw new Error(`send: ${response.status()} ${await response.text()}`);
    }
    const wait = Number(response.headers()["retry-after"] ?? "1");
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
  throw new Error("send: still refused after 8 attempts");
}

export const composer = (page: Page): Locator => page.getByRole("textbox", { name: /^Message / });
export const messages = (page: Page): Locator => page.getByTestId("message");
export const bodies = (page: Page): Locator =>
  page.getByTestId("message").locator("[data-message-body]");

/** The text of every stored message on screen, top to bottom. */
export async function bodyTexts(page: Page): Promise<string[]> {
  return page
    .getByTestId("message")
    .evaluateAll((rows) =>
      rows.map(
        (row) =>
          row.querySelector("[data-message-body] > div")?.textContent ??
          (row.querySelector("[data-testid=tombstone]") === null ? "" : "(deleted)"),
      ),
    );
}

export const sidebarLink = (page: Page, name: string): Locator =>
  page
    .getByRole("complementary", { name: "Workspace navigation" })
    .getByRole("link", { name: new RegExp(`^${name}`) });

export interface Seat {
  person: Person;
  context: BrowserContext;
  page: Page;
}

/** A browser of their own for `person`. */
export async function seat(browser: Browser, person: Person): Promise<Seat> {
  const context = await contextFor(browser, person);
  return { person, context, page: await context.newPage() };
}

/** A team of two, each in a browser of their own, both looking at the team's channel. */
export async function pair(
  browser: Browser,
  label: string,
): Promise<{ team: Team; a: Seat; b: Seat }> {
  const team = await createTeam(1, { label });
  const a = await seat(browser, team.owner);
  const b = await seat(browser, team.members[0]!);
  await openConversation(a.page, team, team.channelId);
  await openConversation(b.page, team, team.channelId);
  return { team, a, b };
}

/** Types into the composer and presses Enter. */
export async function say(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await composer(page).press("Enter");
}

/** Presses Tab until `target` has focus: proves it is reachable by keyboard. */
export async function tabTo(page: Page, target: Locator, maxPresses = 60): Promise<void> {
  for (let press = 0; press < maxPresses; press += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error("element not reachable with Tab");
}
