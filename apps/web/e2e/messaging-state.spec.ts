import { expect, type Page, test } from "@playwright/test";
import { countMessages, seedMessages } from "./support/db";
import {
  bodyTexts,
  composer,
  conversationUrl,
  createTeam,
  messages,
  openConversation,
  pair,
  say,
  seat,
  sendAs,
  sidebarLink,
} from "./support/messaging";
import { MAIN_URL } from "./support/server";

/**
 * Optimistic sends, unread badges and read tracking, history paging and
 * what the client does when access is taken away (ROADMAP M3 criterion 8
 * and the client's revocation behaviour).
 */

const ORIGIN = { headers: { Origin: MAIN_URL } };

const rowTexts = (page: Page): Promise<string[]> =>
  page
    .locator("[data-row]")
    .evaluateAll((rows) =>
      rows.map((row) => row.querySelector("[data-message-body] > div")?.textContent ?? ""),
    );

test.describe("optimistic send", () => {
  test("a delayed send shows as pending at once and confirms in place", async ({ browser }) => {
    const { team, a, b } = await pair(browser, "pending");
    await say(a.page, "already here");
    await expect(messages(a.page)).toHaveCount(1);

    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await a.page.route("**/api/v1/conversations/*/messages", async (route) => {
      if (route.request().method() === "POST") await held;
      await route.continue();
    });
    await say(a.page, "slow one");
    const pending = a.page.getByTestId("pending-message");
    await expect(pending).toHaveCount(1);
    await expect(pending.locator("[data-message-body]")).toHaveAttribute("data-status", "sending");
    await expect(pending).toContainText("slow one");
    await expect(pending).toContainText("Sending…");
    await expect(composer(a.page)).toHaveValue("");
    // Nothing reached the server yet, and the row is already in its place.
    expect(await countMessages(team.channelId)).toBe(1);
    expect(await rowTexts(a.page)).toEqual(["already here", "slow one"]);

    release();
    await expect(pending).toHaveCount(0);
    await expect(messages(a.page)).toHaveCount(2);
    expect(await rowTexts(a.page)).toEqual(["already here", "slow one"]);
    await expect(messages(b.page)).toHaveCount(2);
    expect(await countMessages(team.channelId)).toBe(2);
    await a.context.close();
    await b.context.close();
  });

  test("a failing send ends as failed with Retry and Discard; Retry sends the same clientMessageId and exactly one row exists", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const { team, a, b } = await pair(browser, "failing");
    const sentIds: string[] = [];
    let mode: "refuse" | "lose the answer" | "pass" = "refuse";
    await a.page.route("**/api/v1/conversations/*/messages", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const body = route.request().postDataJSON() as { clientMessageId: string };
      sentIds.push(body.clientMessageId);
      if (mode === "pass") return route.continue();
      if (mode === "lose the answer") {
        // The request reaches the server; its answer never reaches the browser.
        mode = "pass";
        await route.fetch().catch(() => undefined);
      }
      await route.abort("connectionfailed");
    });

    await say(a.page, "hard to send");
    const pending = a.page.getByTestId("pending-message");
    await expect(pending).toHaveCount(1);
    await expect(pending.locator("[data-message-body]")).toHaveAttribute("data-status", "sending");
    await expect(pending.locator("[data-message-body]")).toHaveAttribute("data-status", "failed", {
      timeout: 30_000,
    });
    await expect(pending.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(pending.getByRole("button", { name: "Discard" })).toBeVisible();
    // Five automatic attempts, none of which reached the server.
    expect(sentIds).toHaveLength(5);
    expect(await countMessages(team.channelId)).toBe(0);
    await expect(messages(b.page)).toHaveCount(0);

    // Retry: the server stores it but the answer is lost, so the client asks
    // again with the same ID and the server answers with the stored message.
    mode = "lose the answer";
    await pending.getByRole("button", { name: "Retry" }).click();
    await expect(pending).toHaveCount(0);
    for (const page of [a.page, b.page]) {
      await expect(messages(page)).toHaveCount(1);
      expect(await bodyTexts(page)).toEqual(["hard to send"]);
    }
    await expect.poll(() => sentIds.length).toBe(7);
    expect(new Set(sentIds).size).toBe(1);
    expect(await countMessages(team.channelId)).toBe(1);
    await expect(a.page.locator("[data-row]")).toHaveCount(1);

    // Discard removes a failed message for good.
    mode = "refuse";
    await say(a.page, "never mind");
    await expect(pending.getByRole("button", { name: "Discard" })).toBeVisible({
      timeout: 30_000,
    });
    await pending.getByRole("button", { name: "Discard" }).click();
    await expect(pending).toHaveCount(0);
    await expect(messages(a.page)).toHaveCount(1);
    expect(await countMessages(team.channelId)).toBe(1);
    await a.context.close();
    await b.context.close();
  });
});

test.describe("unread badges and read tracking (M3 criterion 8)", () => {
  test('criterion 8: badges are exact for 0, 1 and 150 unread ("99+"), and reading in one tab clears the badge in a second tab within 1 s', async ({
    browser,
  }) => {
    const team = await createTeam(1, { label: "unread" });
    const reader = await seat(browser, team.members[0]!);
    const first = reader.page;
    const second = await reader.context.newPage();
    await openConversation(first, team, team.generalId);
    await openConversation(second, team, team.generalId);
    const link = (page: Page) => sidebarLink(page, team.channelName);
    const badge = (page: Page) => link(page).getByTestId("unread-badge");

    // 0 unread: no badge, not bold.
    for (const page of [first, second]) {
      await expect(link(page)).toBeVisible();
      await expect(badge(page)).toHaveCount(0);
      await expect(link(page)).not.toHaveAttribute("data-unread", "true");
    }

    // 1 unread, live.
    await sendAs(team.owner.client, team.channelId, "one");
    for (const page of [first, second]) {
      await expect(badge(page)).toHaveText("1");
      await expect(link(page)).toHaveAttribute("data-unread", "true");
      await expect(link(page)).toHaveCSS("font-weight", "600");
      await expect(link(page)).toHaveAccessibleName(/1 unread message$/);
    }

    // 150 unread: 148 more stored without events, then one live.
    await seedMessages(team.channelId, team.owner.userId, 148, "bulk");
    await sendAs(team.owner.client, team.channelId, "the 150th");
    for (const page of [first, second]) {
      await expect(link(page)).toHaveAccessibleName(/150 unread messages$/);
      await expect(badge(page)).toHaveText("99+");
    }
    const listed = (await (
      await reader.context.request.get(
        `/api/v1/workspaces/${team.tenant.workspaceId}/conversations`,
      )
    ).json()) as { data: { conversation: { id: string }; unreadCount: number }[] };
    expect(listed.data.find((entry) => entry.conversation.id === team.channelId)?.unreadCount).toBe(
      150,
    );

    // The first tab opens the channel and reads to the end.
    const marked = first.waitForResponse(
      (response) =>
        response.url().endsWith(`/conversations/${team.channelId}/read`) &&
        response.request().method() === "POST",
    );
    await link(first).click();
    expect((await marked).status()).toBe(200);
    const answered = Date.now();
    await expect(badge(second)).toHaveCount(0, { timeout: 1000 });
    expect(Date.now() - answered).toBeLessThan(1000);
    await expect(badge(first)).toHaveCount(0);
    await expect(link(second)).not.toHaveAttribute("data-unread", "true");
    await reader.context.close();
  });

  test("opening a conversation with unread messages shows the new-messages divider at the read position", async ({
    browser,
  }) => {
    const team = await createTeam(1, { label: "divider" });
    const reader = team.members[0]!;
    await sendAs(team.owner.client, team.channelId, "read one");
    await sendAs(team.owner.client, team.channelId, "read two");
    const read = await reader.client.post(`/api/v1/conversations/${team.channelId}/read`, {
      data: { sequence: 2 },
    });
    expect(read.status()).toBe(200);
    await sendAs(team.owner.client, team.channelId, "new one");
    await sendAs(team.owner.client, team.channelId, "new two");

    const b = await seat(browser, reader);
    await openConversation(b.page, team, team.channelId);
    await expect(messages(b.page)).toHaveCount(4);
    const order = await b.page
      .getByTestId("message-list")
      .locator("[data-testid=new-messages-divider], [data-message-body] > div")
      .evaluateAll((nodes) =>
        nodes.map((node) =>
          node.getAttribute("data-testid") === "new-messages-divider" ? "|" : node.textContent,
        ),
      );
    expect(order).toEqual(["read one", "read two", "|", "new one", "new two"]);
    await b.context.close();
  });
});

test.describe("history", () => {
  test("older pages load on scroll up without moving what is read, the DOM holds at most 500 messages, and jump to latest returns", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const team = await createTeam(1, { label: "history" });
    await seedMessages(team.channelId, team.owner.userId, 620, "m");
    // Everything is read: the conversation opens at its end.
    const read = await team.members[0]!.client.post(
      `/api/v1/conversations/${team.channelId}/read`,
      { data: { sequence: 620 } },
    );
    expect(read.status()).toBe(200);
    const b = await seat(browser, team.members[0]!);
    await openConversation(b.page, team, team.channelId);
    const list = b.page.getByTestId("message-list");
    await expect(messages(b.page).last()).toContainText("m 620");
    await expect(messages(b.page).last()).toBeInViewport();

    const firstText = async () =>
      (await messages(b.page).first().locator("[data-message-body] > div").textContent()) ?? "";
    const row = (text: string) =>
      b.page.getByTestId("message").filter({
        has: b.page.locator("[data-message-body] > div", { hasText: new RegExp(`^${text}$`) }),
      });
    const loaded = new Set<string>(await bodyTexts(b.page));
    expect(await firstText()).toBe("m 571");

    // Scroll to the top again and again; each time an older page goes in above.
    for (let turn = 0; turn < 14 && !loaded.has("m 1"); turn += 1) {
      const anchor = await firstText();
      // To the very top; where the first message sits there is where it must stay.
      const offsetBefore = await list.evaluate((element, text) => {
        element.scrollTo({ top: 0 });
        const first = [...element.querySelectorAll("[data-testid=message]")].find(
          (candidate) => candidate.querySelector("[data-message-body] > div")?.textContent === text,
        );
        return first?.getBoundingClientRect().top ?? Number.NaN;
      }, anchor);
      await expect.poll(firstText, { timeout: 15_000 }).not.toBe(anchor);
      await expect(list).toHaveAttribute("aria-busy", "false");
      // What the reader was looking at did not move.
      const offsetAfter = await row(anchor).evaluate(
        (element) => element.getBoundingClientRect().top,
      );
      expect(Math.abs(offsetAfter - offsetBefore), `page ${turn}`).toBeLessThan(3);
      for (const text of await bodyTexts(b.page)) loaded.add(text);
      expect(await messages(b.page).count()).toBeLessThanOrEqual(500);
    }
    expect(await firstText()).toBe("m 1");
    expect(loaded.size).toBe(620);
    await expect(list).toContainText("This is the start of the conversation.");
    const inDom = await bodyTexts(b.page);
    expect(inDom.length).toBeLessThanOrEqual(500);
    // The window is a run of consecutive messages.
    expect(inDom).toEqual(inDom.map((_, index) => `m ${index + 1}`));

    // Away from the bottom: a new message does not pull the reader down.
    const before = await list.evaluate((element) => element.scrollTop);
    await sendAs(team.owner.client, team.channelId, "arrived while reading history");
    const jump = b.page.getByTestId("jump-to-latest");
    await expect(jump).toBeVisible();
    expect(Math.abs((await list.evaluate((element) => element.scrollTop)) - before)).toBeLessThan(
      3,
    );
    await jump.click();
    await expect(messages(b.page).last()).toContainText("arrived while reading history");
    await expect(messages(b.page).last()).toBeInViewport();
    await expect(jump).toHaveCount(0);
    expect(await messages(b.page).count()).toBeLessThanOrEqual(500);

    // At the bottom: the next message keeps the reader pinned there.
    await sendAs(team.owner.client, team.channelId, "pinned to the bottom");
    await expect(messages(b.page).last()).toContainText("pinned to the bottom");
    await expect(messages(b.page).last()).toBeInViewport();
    await b.context.close();
  });
});

test.describe("revocation", () => {
  test("removed from the channel while it is open: a neutral state within 2 s and the messages are gone", async ({
    browser,
  }) => {
    const team = await createTeam(1, { label: "removed", visibility: "private" });
    const b = await seat(browser, team.members[0]!);
    await sendAs(team.owner.client, team.channelId, "you will not see this again");
    await openConversation(b.page, team, team.channelId);
    await expect(messages(b.page)).toHaveCount(1);

    const removed = await team.owner.client.delete(
      `/api/v1/conversations/${team.channelId}/members/${team.members[0]!.userId}`,
    );
    expect(removed.status()).toBe(204);
    const started = Date.now();
    await expect(b.page.getByTestId("conversation-gone")).toBeVisible({ timeout: 2000 });
    expect(Date.now() - started).toBeLessThan(2000);
    await expect(
      b.page.getByRole("heading", { name: "This conversation is no longer available" }),
    ).toBeVisible();
    await expect(messages(b.page)).toHaveCount(0);
    await expect(b.page.getByText("you will not see this again")).toHaveCount(0);
    await expect(sidebarLink(b.page, team.channelName)).toHaveCount(0);

    // Later messages do not reach the tab, and a reload says the same.
    await sendAs(team.owner.client, team.channelId, "after the removal");
    await b.page.waitForTimeout(500);
    await expect(b.page.getByText("after the removal")).toHaveCount(0);
    await b.page.reload();
    await expect(b.page.getByTestId("conversation-gone")).toBeVisible();
    await b.context.close();
  });

  test("a deleted channel becomes the neutral state for everyone looking at it", async ({
    browser,
  }) => {
    const { team, a, b } = await pair(browser, "deleted");
    const deleted = await team.owner.client.delete(`/api/v1/conversations/${team.channelId}`);
    expect(deleted.status()).toBe(204);
    for (const page of [a.page, b.page]) {
      await expect(page.getByTestId("conversation-gone")).toBeVisible();
      await expect(sidebarLink(page, team.channelName)).toHaveCount(0);
    }
    await a.context.close();
    await b.context.close();
  });

  test("a session revoked elsewhere sends the tab to sign-in", async ({ browser }) => {
    const team = await createTeam(1, { label: "revoked" });
    const person = team.members[0]!;
    const b = await seat(browser, person);
    await sendAs(team.owner.client, team.channelId, "private to members");
    await openConversation(b.page, team, team.channelId);
    await expect(messages(b.page)).toHaveCount(1);

    // The same person, signed in elsewhere (the API client), ends every other session.
    const revoked = await person.client.post("/api/auth/revoke-other-sessions", {
      ...ORIGIN,
      data: {},
    });
    expect(revoked.status()).toBe(200);
    await expect(b.page).toHaveURL(/\/sign-in/, { timeout: 15_000 });
    await expect(b.page.getByText("private to members")).toHaveCount(0);
    await b.context.close();
  });

  test("signing out closes the socket and drops every message", async ({ browser }) => {
    const team = await createTeam(0, { label: "signout" });
    const a = await seat(browser, team.owner);
    await sendAs(team.owner.client, team.channelId, "gone after sign-out");
    const sockets: { closed: boolean }[] = [];
    a.page.on("websocket", (socket) => {
      const entry = { closed: false };
      sockets.push(entry);
      socket.on("close", () => (entry.closed = true));
    });
    await openConversation(a.page, team, team.channelId);
    await expect(messages(a.page)).toHaveCount(1);
    expect(sockets).toHaveLength(1);

    await a.page.getByRole("button", { name: team.owner.account.name, exact: true }).click();
    await a.page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(a.page).toHaveURL(/\/sign-in/);
    await expect.poll(() => sockets.every((socket) => socket.closed)).toBe(true);
    await expect(a.page.getByText("gone after sign-out")).toHaveCount(0);
    // The conversation's address leads to sign-in now.
    await a.page.goto(conversationUrl(team, team.channelId));
    await expect(a.page).toHaveURL(/\/sign-in/);
    await a.context.close();
  });
});
