import { expect, test } from "@playwright/test";
import { browserContext, newAccount, uniqueSlug } from "./support/clients";
import { countMessages } from "./support/db";
import {
  bodyTexts,
  composer,
  createTeam,
  messages,
  openConversation,
  pair,
  say,
  seat,
  sendAs,
  sidebarLink,
  tabTo,
  waitOnline,
} from "./support/messaging";

/**
 * The messaging client in real browsers against the real web server,
 * gateway, PostgreSQL and Redis: the journey, live delivery, the composer
 * and message actions (ROADMAP M3 criteria 1 and 2).
 */

test.describe("journey J1 (M3 criterion 1)", () => {
  test("J1: sign up, name the organization, land in #general, send a first message and find it after a reload, keyboard only", async ({
    browser,
  }) => {
    const context = await browserContext(browser);
    const page = await context.newPage();
    const account = newAccount("j1");

    await page.goto("/sign-up");
    await tabTo(page, page.getByLabel("Name"));
    await page.keyboard.type(account.name);
    await tabTo(page, page.getByLabel("Email"));
    await page.keyboard.type(account.email);
    await tabTo(page, page.getByLabel("Password"));
    await page.keyboard.type(account.password);
    await page.keyboard.press("Enter");

    // Signed in at once and asked for an organization.
    await expect(
      page.getByRole("heading", { name: "You are not in a workspace yet" }),
    ).toBeVisible();
    await tabTo(page, page.getByRole("link", { name: "Create an organization" }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/onboarding$/);
    await tabTo(page, page.getByLabel("Organization name"));
    await page.keyboard.type(`Amina Org ${uniqueSlug("j")}`);
    await expect(page.getByRole("status").filter({ hasText: "Available." })).toBeVisible();
    await page.keyboard.press("Enter");

    // She lands in #general, connected: no connection warning is shown.
    await expect(page).toHaveURL(/\/w\/[0-9a-f-]{36}\/c\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();
    await waitOnline(page);
    await expect(page.getByTestId("connection-status")).toBeEmpty();

    // The composer has focus on arrival: she types and presses Enter.
    await expect(composer(page)).toBeFocused();
    await page.keyboard.type("Hello, this is my first message");
    await page.keyboard.press("Enter");
    await expect(messages(page)).toHaveCount(1);
    await expect(page.getByTestId("pending-message")).toHaveCount(0);
    await expect(composer(page)).toHaveValue("");

    await page.reload();
    await expect(messages(page)).toHaveCount(1);
    expect(await bodyTexts(page)).toEqual(["Hello, this is my first message"]);
    await context.close();
  });
});

test.describe("live delivery (M3 criterion 2)", () => {
  test("a message sent in one browser appears in the other without a reload", async ({
    browser,
  }) => {
    const { team, a, b } = await pair(browser, "live");
    await sendAs(team.owner.client, team.channelId, "Before anyone typed");
    await expect(messages(b.page)).toHaveCount(1);

    await say(a.page, "Hello from **Alice**");
    await expect(messages(b.page)).toHaveCount(2);
    expect(await bodyTexts(b.page)).toEqual(["Before anyone typed", "Hello from Alice"]);
    await expect(b.page.locator("[data-message-body] strong")).toHaveText("Alice");
    await expect(messages(a.page)).toHaveCount(2);
    await expect(a.page.getByTestId("pending-message")).toHaveCount(0);
    await a.context.close();
    await b.context.close();
  });

  test("criterion 2: 200 interleaved messages from two browsers arrive as the same 200, in the same order, with no duplicate", async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const { team, a, b } = await pair(browser, "interleave");
    const typed: Record<"a" | "b", string[]> = { a: [], b: [] };
    // 10 rounds of 20: both browsers type 10 messages each at the same time.
    // A round every 5.5 s keeps each person inside 20 sends per 10 s.
    for (let round = 0; round < 10; round += 1) {
      const started = Date.now();
      await Promise.all(
        (["a", "b"] as const).map(async (name) => {
          const side = name === "a" ? a : b;
          for (let n = 0; n < 10; n += 1) {
            const text = `${name}-${round}-${n}`;
            typed[name].push(text);
            await say(side.page, text);
          }
        }),
      );
      if (round < 9) await a.page.waitForTimeout(Math.max(0, 5500 - (Date.now() - started)));
    }
    for (const side of [a, b]) {
      await expect(side.page.getByTestId("pending-message")).toHaveCount(0, { timeout: 30_000 });
      await expect(messages(side.page)).toHaveCount(200, { timeout: 30_000 });
    }
    const [fromA, fromB] = [await bodyTexts(a.page), await bodyTexts(b.page)];
    expect(fromA).toEqual(fromB);
    expect(new Set(fromA).size).toBe(200);
    expect(new Set(fromA)).toEqual(new Set([...typed.a, ...typed.b]));
    expect(await countMessages(team.channelId)).toBe(200);
    // Each side's own messages kept the order they were typed in.
    expect(fromA.filter((text) => text.startsWith("a-"))).toEqual(typed.a);
    expect(fromA.filter((text) => text.startsWith("b-"))).toEqual(typed.b);
    // And the two sides really were interleaved.
    const firstB = fromA.findIndex((text) => text.startsWith("b-"));
    expect(firstB).toBeLessThan(10);
    await a.context.close();
    await b.context.close();
  });
});

test.describe("composer", () => {
  test("Shift+Enter adds a line, Enter sends, and an IME composition never sends on Enter", async ({
    browser,
  }) => {
    const { a, b } = await pair(browser, "composer");
    const box = composer(a.page);
    await box.click();
    await a.page.keyboard.type("first line");
    await a.page.keyboard.press("Shift+Enter");
    await a.page.keyboard.type("second line");
    await expect(box).toHaveValue("first line\nsecond line");
    await expect(messages(a.page)).toHaveCount(0);

    // An input method is composing: Enter confirms the candidate, it must not send.
    await box.evaluate((element) => {
      element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      // Safari reports the confirming Enter after the composition, as key code 229.
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await a.page.waitForTimeout(300);
    await expect(messages(a.page)).toHaveCount(0);
    await expect(a.page.getByTestId("pending-message")).toHaveCount(0);
    await expect(box).toHaveValue("first line\nsecond line");
    await box.evaluate((element) => {
      element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
    });

    await a.page.keyboard.press("Enter");
    await expect(messages(b.page)).toHaveCount(1);
    await expect(b.page.locator("[data-message-body] > div").first()).toHaveText(
      /first line\s*second line/,
    );
    await expect(b.page.locator("[data-message-body] br")).toHaveCount(1);
    await expect(box).toHaveValue("");
    await a.context.close();
    await b.context.close();
  });

  test("the counter appears near the 4,000-character limit and a longer text cannot be sent", async ({
    browser,
  }) => {
    const { a, b } = await pair(browser, "limit");
    const box = composer(a.page);
    await box.fill("x".repeat(3700));
    await expect(a.page.getByTestId("composer-counter")).toHaveCount(0);
    await box.fill("x".repeat(3990));
    await expect(a.page.getByTestId("composer-counter")).toContainText("3,990");
    await box.fill("x".repeat(4001));
    await expect(a.page.getByTestId("composer-counter")).toContainText("4,001");
    await expect(a.page.getByRole("button", { name: "Send" })).toBeDisabled();
    await box.press("Enter");
    await a.page.waitForTimeout(300);
    await expect(a.page.getByTestId("pending-message")).toHaveCount(0);
    await expect(messages(a.page)).toHaveCount(0);
    await box.fill("y".repeat(4000));
    await box.press("Enter");
    await expect(messages(b.page)).toHaveCount(1);
    await a.context.close();
    await b.context.close();
  });

  test("a draft is kept per conversation in memory only, and nothing of a message reaches storage, the URL or the console", async ({
    browser,
  }) => {
    const team = await createTeam(0, { label: "draft" });
    const a = await seat(browser, team.owner);
    const logged: string[] = [];
    a.page.on("console", (message) => logged.push(message.text()));
    await openConversation(a.page, team, team.channelId);

    const secret = `draft-${uniqueSlug("s")}`;
    await composer(a.page).fill(`${secret} unsent`);
    await sidebarLink(a.page, "general").click();
    await expect(a.page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();
    await expect(composer(a.page)).toHaveValue("");
    await composer(a.page).fill(`${secret} in general`);
    await sidebarLink(a.page, team.channelName).click();
    await expect(a.page.getByRole("heading", { level: 1, name: team.channelName })).toBeVisible();
    await expect(composer(a.page)).toHaveValue(`${secret} unsent`);
    await composer(a.page).press("Enter");
    await expect(messages(a.page)).toHaveCount(1);
    await sidebarLink(a.page, "general").click();
    await expect(composer(a.page)).toHaveValue(`${secret} in general`);

    const stored = await a.page.evaluate(() => ({
      local: JSON.stringify(Object.entries(localStorage)),
      session: JSON.stringify(Object.entries(sessionStorage)),
      cookie: document.cookie,
      url: location.href,
    }));
    for (const [place, value] of Object.entries(stored)) {
      expect(value, place).not.toContain(secret);
      expect(value, place).not.toMatch(/ticket/i);
    }
    expect(logged.join("\n")).not.toContain(secret);

    // The draft lives in memory: a reload drops it.
    await a.page.reload();
    await expect(a.page.getByTestId("conversation")).toBeVisible();
    await expect(composer(a.page)).toHaveValue("");
    await a.context.close();
  });

  test("mention autocomplete by keyboard: the mention is stored, rendered by name and counted for the mentioned person", async ({
    browser,
  }) => {
    const team = await createTeam(2, { label: "mention" });
    const target = team.members[0]!;
    const a = await seat(browser, team.owner);
    const b = await seat(browser, target);
    await openConversation(a.page, team, team.channelId);
    // The mentioned person is elsewhere, in #general.
    await openConversation(b.page, team, team.generalId);

    await composer(a.page).click();
    await a.page.keyboard.type("Please look, @E2E mention-0");
    const list = a.page.getByRole("listbox", { name: "People to mention" });
    await expect(list.getByRole("option")).toHaveCount(1);
    await expect(list.getByRole("option", { name: target.account.name })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await a.page.keyboard.press("Enter");
    await expect(list).toHaveCount(0);
    await expect(composer(a.page)).toHaveValue(`Please look, @${target.account.name} `);
    await expect(messages(a.page)).toHaveCount(0);
    await a.page.keyboard.type("thanks");
    await a.page.keyboard.press("Enter");

    await expect(messages(a.page)).toHaveCount(1);
    await expect(
      a.page.locator("[data-message-body] span", { hasText: `@${target.account.name}` }),
    ).toHaveCount(1);
    const stored = await team.owner.client.get(`/api/v1/conversations/${team.channelId}/messages`);
    const [message] = ((await stored.json()) as { data: { body: string; mentions: string[] }[] })
      .data;
    expect(message?.mentions).toEqual([target.userId]);
    expect(message?.body).toBe(`Please look, <@${target.userId}> thanks`);

    // A distinct badge for the mention, next to the unread count.
    const link = sidebarLink(b.page, team.channelName);
    await expect(link.getByTestId("mention-badge")).toHaveText("@1");
    await expect(link.getByTestId("unread-badge")).toHaveText("1");
    await expect(link).toHaveAccessibleName(/1 unread message, 1 mention/);

    // Arrow keys move through several candidates; Escape closes the list and keeps the text.
    await a.page.keyboard.type("@E2E mention");
    await expect(list.getByRole("option")).toHaveCount(2);
    await expect(list.getByRole("option").first()).toHaveAttribute("aria-selected", "true");
    await a.page.keyboard.press("ArrowDown");
    await expect(list.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
    await a.page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(composer(a.page)).toHaveValue("@E2E mention");
    await a.context.close();
    await b.context.close();
  });
});

test.describe("message actions", () => {
  test("edit own message inline (Up arrow, Escape cancels), delete with confirmation; both show in the other browser", async ({
    browser,
  }) => {
    const { a, b } = await pair(browser, "actions");
    await say(a.page, "first draft");
    await expect(messages(b.page)).toHaveCount(1);
    await say(b.page, "a reply from the other side");
    await expect(messages(a.page)).toHaveCount(2);

    // Up arrow in the empty composer edits the last message of one's own.
    await composer(a.page).press("ArrowUp");
    const edit = a.page.getByRole("textbox", { name: "Edit message" });
    await expect(edit).toBeFocused();
    await expect(edit).toHaveValue("first draft");
    await edit.fill("abandoned change");
    await edit.press("Escape");
    await expect(edit).toHaveCount(0);
    expect(await bodyTexts(a.page)).toEqual(["first draft", "a reply from the other side"]);
    await expect(composer(a.page)).toBeFocused();

    await composer(a.page).press("ArrowUp");
    await edit.fill("final text");
    await edit.press("Enter");
    await expect(edit).toHaveCount(0);
    for (const page of [a.page, b.page]) {
      await expect(messages(page).first().locator("[data-message-body] > div")).toHaveText(
        "final text",
      );
      await expect(messages(page).first().getByTestId("edited-mark")).toHaveText("(edited)");
    }

    // The other person (a member, not an admin) is offered nothing on it.
    await expect(
      messages(b.page)
        .first()
        .getByRole("button", { name: /^Actions for message/ }),
    ).toHaveCount(0);

    // Delete through the menu, by keyboard, with a confirmation.
    const actions = messages(a.page)
      .first()
      .getByRole("button", { name: /^Actions for message/ });
    await actions.focus();
    await a.page.keyboard.press("Enter");
    await a.page.getByRole("menuitem", { name: "Delete message…" }).press("Enter");
    const dialog = a.page.getByRole("dialog", { name: "Delete this message?" });
    await expect(dialog).toContainText("Delete this message?");
    await a.page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(a.page.getByTestId("tombstone")).toHaveCount(0);
    await actions.click();
    await a.page.getByRole("menuitem", { name: "Delete message…" }).click();
    await dialog.getByRole("button", { name: "Delete message" }).click();
    for (const page of [a.page, b.page]) {
      await expect(page.getByTestId("tombstone")).toHaveCount(1);
      expect(await bodyTexts(page)).toEqual(["(deleted)", "a reply from the other side"]);
    }
    await a.context.close();
    await b.context.close();
  });

  test("a refusal from the API is shown, whatever the controls offered", async ({ browser }) => {
    const { team, a, b } = await pair(browser, "refusal");
    await say(b.page, "mine to edit");
    await expect(messages(a.page)).toHaveCount(1);

    // The owner archives the channel while the member's edit is on its way.
    await composer(b.page).press("ArrowUp");
    const edit = b.page.getByRole("textbox", { name: "Edit message" });
    await edit.fill("too late");
    await b.page.route("**/api/v1/conversations/*/messages/*", async (route) => {
      const archived = await team.owner.client.post(
        `/api/v1/conversations/${team.channelId}/archive`,
      );
      expect(archived.status()).toBe(200);
      await route.continue();
    });
    await edit.press("Enter");
    await expect(b.page.getByRole("alert").filter({ hasText: /archived/i })).toBeVisible();
    await b.page.unroute("**/api/v1/conversations/*/messages/*");
    // The composer gives way to a plain explanation, and the text is unchanged.
    await expect(b.page.getByTestId("composer-notice")).toContainText(/archived/i);
    await expect(composer(b.page)).toHaveCount(0);
    await b.page.reload();
    await expect(messages(b.page)).toHaveCount(1);
    expect(await bodyTexts(b.page)).toEqual(["mine to edit"]);
    await a.context.close();
    await b.context.close();
  });
});
