import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { signedInUser, uniqueIp, uniqueSlug } from "./support/clients";
import { seedMember, seedMessages } from "./support/db";
import {
  composer,
  contextFor,
  conversationsOf,
  conversationUrl,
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
import { MAIN_URL } from "./support/server";

/**
 * The screens around the conversation: channels (browse, create, settings),
 * direct messages, the workspace menu, where a workspace opens, and the
 * accessibility and narrow-screen requirements of all of them.
 */

async function seriousViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  return results.violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map(
      (violation) =>
        `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`,
    );
}

const settingsButton = (page: Page) => page.getByRole("button", { name: /Channel settings$/ });

test.describe("channels", () => {
  test("create a channel from the sidebar by keyboard; another member finds it in the browser and joins; a rename and a topic reach them live", async ({
    browser,
  }) => {
    const team = await createTeam(1, { label: "channels" });
    const a = await seat(browser, team.owner);
    const b = await seat(browser, team.members[0]!);
    await openConversation(a.page, team, team.generalId);
    const name = `launch-${uniqueSlug("c").slice(-6)}`;

    // Keyboard only: the add action, the form, Enter.
    await tabTo(a.page, a.page.getByRole("button", { name: "Create channel" }));
    await a.page.keyboard.press("Enter");
    const dialog = a.page.getByRole("dialog", { name: "Create a channel" });
    await expect(dialog.getByLabel("Name")).toBeFocused();
    await a.page.keyboard.type(name);
    await tabTo(a.page, dialog.getByLabel("Topic (optional)"));
    await a.page.keyboard.type("Everything about the launch");
    await expect(dialog.getByRole("radio", { name: /^Public/ })).toBeChecked();
    await a.page.keyboard.press("Enter");
    await expect(a.page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);
    await expect(a.page.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(a.page.getByTestId("conversation-topic")).toHaveText(
      "Everything about the launch",
    );
    await expect(sidebarLink(a.page, name)).toHaveAttribute("aria-current", "page");
    await expect(a.page.getByRole("heading", { name: "No messages yet" })).toBeVisible();
    await expect(a.page.getByTestId("member-count")).toContainText("1 member");

    // A name that is taken is explained in plain words.
    await a.page.getByRole("button", { name: "Create channel" }).click();
    await dialog.getByLabel("Name").fill(name);
    await dialog.getByRole("button", { name: "Create channel" }).click();
    await expect(dialog.getByText(/already exists/)).toBeVisible();
    await a.page.keyboard.press("Escape");

    // The other member browses, searches and joins.
    await b.page.goto(`/w/${team.tenant.workspaceId}/channels`);
    await expect(b.page.getByRole("heading", { level: 1, name: "Channels" })).toBeVisible();
    const rows = b.page.getByRole("list", { name: "Public channels" }).getByRole("listitem");
    await expect(rows.filter({ hasText: "general" })).toContainText("Joined");
    await b.page.getByLabel("Search channels").fill(name.slice(0, 8));
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Everything about the launch");
    await expect(rows.first()).toContainText("1 member");
    await b.page.getByRole("button", { name: `Join #${name}` }).click();
    await expect(b.page.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(sidebarLink(b.page, name)).toBeVisible();
    await waitOnline(b.page);
    // The creator sees the count change without a reload.
    await expect(a.page.getByTestId("member-count")).toContainText("2 members");

    // Rename and topic from the settings: both browsers follow.
    await settingsButton(a.page).click();
    const settings = a.page.getByRole("dialog", { name: `#${name} settings` });
    const renamed = `${name}-v2`;
    await settings.getByLabel("Name").fill(renamed);
    await settings.getByLabel("Topic").fill("Now with a plan");
    await settings.getByRole("button", { name: "Save" }).click();
    // The dialog follows the new name; behind it, so does everything else.
    await expect(a.page.getByRole("dialog", { name: `#${renamed} settings` })).toBeVisible();
    await expect(a.page.getByText("Channel updated", { exact: true })).toBeVisible();
    // Escape dismisses the newest layer first: the toast, then the dialog.
    await expect(async () => {
      await a.page.keyboard.press("Escape");
      await expect(a.page.getByRole("dialog")).toHaveCount(0, { timeout: 500 });
    }).toPass();
    for (const page of [a.page, b.page]) {
      await expect(page.getByRole("heading", { level: 1, name: renamed })).toBeVisible();
      await expect(page.getByTestId("conversation-topic")).toHaveText("Now with a plan");
      await expect(sidebarLink(page, renamed)).toBeVisible();
    }
    await a.context.close();
    await b.context.close();
  });

  test("settings: add and remove a member, archive and unarchive, delete; the other browser follows each step", async ({
    browser,
  }) => {
    const team = await createTeam(2, { label: "settings", visibility: "private" });
    const [kept, outsider] = team.members as [(typeof team.members)[0], (typeof team.members)[0]];
    // The second member is not in the channel yet.
    const removed = await team.owner.client.delete(
      `/api/v1/conversations/${team.channelId}/members/${outsider.userId}`,
    );
    expect(removed.status()).toBe(204);
    const a = await seat(browser, team.owner);
    const b = await seat(browser, outsider);
    await openConversation(a.page, team, team.channelId);
    await openConversation(b.page, team, team.generalId);
    await expect(sidebarLink(b.page, team.channelName)).toHaveCount(0);

    await settingsButton(a.page).click();
    const settings = a.page.getByRole("dialog", { name: `#${team.channelName} settings` });
    await expect(settings.getByRole("heading", { name: "Members (2)" })).toBeVisible();

    // Add: the person gets the channel in their sidebar at once.
    await settings.getByLabel("Add people").fill("E2E settings-1");
    await settings.getByRole("checkbox", { name: outsider.account.name }).check();
    await settings.getByRole("button", { name: "Add to channel" }).click();
    await expect(settings.getByRole("heading", { name: "Members (3)" })).toBeVisible();
    await expect(sidebarLink(b.page, team.channelName)).toBeVisible();

    // Remove, with a confirmation: it leaves their sidebar.
    await settings.getByRole("button", { name: `Remove ${outsider.account.name}` }).click();
    const confirm = a.page.getByRole("dialog", { name: `Remove ${outsider.account.name}?` });
    await confirm.getByRole("button", { name: "Remove" }).click();
    await expect(settings.getByRole("heading", { name: "Members (2)" })).toBeVisible();
    await expect(sidebarLink(b.page, team.channelName)).toHaveCount(0);

    // Archive: the remaining member's composer gives way to an explanation.
    const c = await seat(browser, kept);
    await openConversation(c.page, team, team.channelId);
    await settings.getByRole("button", { name: "Archive…" }).click();
    await a.page
      .getByRole("dialog", { name: `Archive #${team.channelName}?` })
      .getByRole("button", { name: "Archive" })
      .click();
    await expect(settings.getByRole("button", { name: "Unarchive…" })).toBeVisible();
    await expect(c.page.getByTestId("composer-notice")).toContainText(/archived/i);
    await settings.getByRole("button", { name: "Unarchive…" }).click();
    await a.page
      .getByRole("dialog", { name: `Unarchive #${team.channelName}?` })
      .getByRole("button", { name: "Unarchive" })
      .click();
    await expect(composer(c.page)).toBeVisible();

    // Delete: gone for everyone, and the owner lands somewhere that exists.
    await settings.getByRole("button", { name: "Delete channel…" }).click();
    await a.page
      .getByRole("dialog", { name: `Delete #${team.channelName}?` })
      .getByRole("button", { name: "Delete channel" })
      .click();
    await expect(a.page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();
    await expect(sidebarLink(a.page, team.channelName)).toHaveCount(0);
    await expect(c.page.getByTestId("conversation-gone")).toBeVisible();
    for (const side of [a, b, c]) await side.context.close();
  });

  test("LAST_MEMBER and DEFAULT_CHANNEL are explained in plain words; leaving an ordinary channel works", async ({
    browser,
  }) => {
    const team = await createTeam(1, { label: "leave", visibility: "private" });
    const a = await seat(browser, team.owner);
    const b = await seat(browser, team.members[0]!);

    // The member leaves: fine, and the channel leaves their sidebar.
    await openConversation(b.page, team, team.channelId);
    await settingsButton(b.page).click();
    await b.page.getByRole("button", { name: "Leave channel…" }).click();
    await b.page
      .getByRole("dialog", { name: `Leave #${team.channelName}?` })
      .getByRole("button", { name: "Leave channel" })
      .click();
    await expect(b.page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();
    await expect(sidebarLink(b.page, team.channelName)).toHaveCount(0);

    // The owner is now the last member of a private channel.
    await openConversation(a.page, team, team.channelId);
    await settingsButton(a.page).click();
    const settings = a.page.getByRole("dialog", { name: `#${team.channelName} settings` });
    await settings.getByRole("button", { name: "Leave channel…" }).click();
    await a.page
      .getByRole("dialog", { name: `Leave #${team.channelName}?` })
      .getByRole("button", { name: "Leave channel" })
      .click();
    await expect(settings.getByRole("alert")).toHaveText(
      "A private channel must keep at least one member. Add someone else first, or delete the channel.",
    );
    await a.page.keyboard.press("Escape");
    await expect(a.page.getByRole("heading", { level: 1, name: team.channelName })).toBeVisible();
    await expect(sidebarLink(a.page, team.channelName)).toBeVisible();

    // The default channel cannot be left, and says why.
    await sidebarLink(a.page, "general").click();
    await expect(a.page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();
    await settingsButton(a.page).click();
    const general = a.page.getByRole("dialog", { name: "#general settings" });
    await expect(general).toContainText("Everyone belongs to the default channel");
    await general.getByRole("button", { name: "Leave channel…" }).click();
    await a.page
      .getByRole("dialog", { name: "Leave #general?" })
      .getByRole("button", { name: "Leave channel" })
      .click();
    await expect(general.getByRole("alert")).toContainText(
      "This is the workspace's default channel. Everyone belongs to it",
    );
    await a.context.close();
    await b.context.close();
  });
});

test.describe("direct messages", () => {
  test("a new message to one person opens a DM, to two a group; they appear live in the others' sidebars with an unread badge", async ({
    browser,
  }) => {
    const team = await createTeam(2, { label: "dm" });
    const [bob, carol] = team.members as [(typeof team.members)[0], (typeof team.members)[0]];
    const a = await seat(browser, team.owner);
    const b = await seat(browser, bob);
    await openConversation(a.page, team, team.generalId);
    await openConversation(b.page, team, team.generalId);
    await expect(b.page.getByText("No direct messages yet.")).toBeVisible();

    // One person, by keyboard.
    await tabTo(a.page, a.page.getByRole("button", { name: "New message" }));
    await a.page.keyboard.press("Enter");
    const dialog = a.page.getByRole("dialog", { name: "New message" });
    await expect(dialog.getByLabel("To")).toBeFocused();
    // Nobody chosen yet: said in words, nothing is created.
    await a.page.keyboard.press("Enter");
    await expect(dialog.getByRole("alert")).toHaveText("Choose at least one person.");
    await a.page.keyboard.type("E2E dm-0");
    const option = dialog.getByRole("checkbox", { name: bob.account.name });
    await tabTo(a.page, option);
    await a.page.keyboard.press("Space");
    await expect(dialog.getByRole("list", { name: "Selected people" })).toContainText(
      bob.account.name,
    );
    await tabTo(a.page, dialog.getByRole("button", { name: "Start conversation" }));
    await a.page.keyboard.press("Enter");
    await expect(a.page.getByRole("heading", { level: 1, name: bob.account.name })).toBeVisible();
    await expect(a.page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);
    const dmUrl = a.page.url();

    await say(a.page, "hello in private");
    const dmLink = b.page
      .getByRole("navigation", { name: "Direct messages" })
      .getByRole("link", { name: new RegExp(`^${team.owner.account.name}`) });
    await expect(dmLink.getByTestId("unread-badge")).toHaveText("1");
    await dmLink.click();
    await expect(messages(b.page)).toHaveCount(1);
    await expect(dmLink.getByTestId("unread-badge")).toHaveCount(0);

    // The same person again: the same conversation, not a second one.
    await a.page.getByRole("button", { name: "New message" }).click();
    await dialog.getByLabel("To").fill("E2E dm-0");
    await dialog.getByRole("checkbox", { name: bob.account.name }).check();
    await dialog.getByRole("button", { name: "Start conversation" }).click();
    await expect(a.page).toHaveURL(dmUrl);

    // Two people: a group.
    await a.page.getByRole("button", { name: "New message" }).click();
    await dialog.getByLabel("To").fill("E2E dm-");
    await dialog.getByRole("checkbox", { name: bob.account.name }).check();
    await dialog.getByRole("checkbox", { name: carol.account.name }).check();
    await expect(dialog).toContainText("2 selected");
    await dialog.getByRole("button", { name: "Start conversation" }).click();
    await expect(a.page).not.toHaveURL(dmUrl);
    await expect(a.page.getByRole("heading", { level: 1 })).toContainText(carol.account.name);
    await expect(a.page.getByTestId("member-count")).toContainText("3 members");
    await say(a.page, "hello, both of you");
    await expect(
      b.page.getByRole("navigation", { name: "Direct messages" }).getByRole("link"),
    ).toHaveCount(2);
    const kinds = (await conversationsOf(team.owner.client, team.tenant.workspaceId)).map(
      (summary) => (summary.conversation as unknown as { kind: string }).kind,
    );
    expect(kinds.filter((kind) => kind === "dm")).toHaveLength(1);
    expect(kinds.filter((kind) => kind === "group_dm")).toHaveLength(1);
    await a.context.close();
    await b.context.close();
  });

  test("the picker stops at eight people", async ({ browser }) => {
    const team = await createTeam(9, { label: "eight" });
    const a = await seat(browser, team.owner);
    await openConversation(a.page, team, team.generalId);
    await a.page.getByRole("button", { name: "New message" }).click();
    const dialog = a.page.getByRole("dialog", { name: "New message" });
    await dialog.getByLabel("To").fill("E2E eight-");
    const boxes = dialog.getByRole("group", { name: "People" }).getByRole("checkbox");
    await expect(boxes).toHaveCount(9);
    for (let index = 0; index < 8; index += 1) await boxes.nth(index).check();
    await expect(dialog).toContainText("8 selected");
    await expect(boxes.nth(8)).toBeDisabled();
    await dialog.getByRole("button", { name: "Start conversation" }).click();
    await expect(a.page.getByTestId("member-count")).toContainText("9 members");
    await a.context.close();
  });
});

test.describe("the workspace shell", () => {
  test("a workspace opens on the last conversation read there, else on the default channel", async ({
    browser,
  }) => {
    const team = await createTeam(0, { label: "landing" });
    const a = await seat(browser, team.owner);
    await a.page.goto(`/w/${team.tenant.workspaceId}`);
    await expect(a.page).toHaveURL(new RegExp(`/c/${team.generalId}$`));
    await expect(a.page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();

    await sidebarLink(a.page, team.channelName).click();
    await expect(a.page).toHaveURL(new RegExp(`/c/${team.channelId}$`));
    await expect(a.page.getByTestId("conversation")).toBeVisible();
    await expect
      .poll(async () =>
        (await a.context.cookies()).some(
          (cookie) =>
            cookie.name === "syncspace-last-conversations" &&
            decodeURIComponent(cookie.value).includes(team.channelId),
        ),
      )
      .toBe(true);
    await a.page.goto(`/w/${team.tenant.workspaceId}`);
    await expect(a.page).toHaveURL(new RegExp(`/c/${team.channelId}$`));

    // A remembered conversation that is gone falls back to the default channel.
    const deleted = await team.owner.client.delete(`/api/v1/conversations/${team.channelId}`);
    expect(deleted.status()).toBe(204);
    await a.page.goto(`/w/${team.tenant.workspaceId}`);
    await expect(a.page).toHaveURL(new RegExp(`/c/${team.generalId}$`));
    await a.context.close();
  });

  test("the workspace menu lists the pages the role may open; the server refuses the rest", async ({
    browser,
  }) => {
    const team = await createTeam(1, { label: "menu" });
    const a = await seat(browser, team.owner);
    const b = await seat(browser, team.members[0]!);
    await openConversation(a.page, team, team.generalId);
    await openConversation(b.page, team, team.generalId);

    const items = async (page: Page) => {
      await page.getByRole("button", { name: /Workspace menu/ }).click();
      const names = await page.getByRole("menu").getByRole("menuitem").allTextContents();
      await page.keyboard.press("Escape");
      return names.map((name) => name.trim());
    };
    expect((await items(a.page)).slice(0, 5)).toEqual([
      "Members",
      "Invitations",
      "Audit log",
      "Workspace settings",
      "Organization settings",
    ]);
    const forMember = await items(b.page);
    expect(forMember).toContain("Members");
    for (const hidden of [
      "Invitations",
      "Audit log",
      "Workspace settings",
      "Organization settings",
    ]) {
      expect(forMember).not.toContain(hidden);
    }
    // Hidden entries are a convenience: the pages themselves refuse.
    const audit = await b.context.request.get(
      `/api/v1/workspaces/${team.tenant.workspaceId}/audit-log`,
    );
    expect([403, 404]).toContain(audit.status());

    // The account menu sits at the bottom of the sidebar.
    const sidebar = a.page.getByRole("complementary", { name: "Workspace navigation" });
    await sidebar.getByRole("button", { name: team.owner.account.name, exact: true }).click();
    await expect(a.page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await a.context.close();
    await b.context.close();
  });

  test("a guest sees no channel browser and no create action, and the browser page is not found", async ({
    browser,
  }) => {
    const team = await createTeam(0, { label: "guest" });
    const guest = await signedInUser("guest-person");
    await seedMember(team.tenant.organizationId, team.tenant.workspaceId, guest.userId, "guest");
    const added = await team.owner.client.post(`/api/v1/conversations/${team.channelId}/members`, {
      data: { userIds: [guest.userId] },
    });
    expect(added.status()).toBe(200);
    const g = await seat(browser, guest);
    await openConversation(g.page, team, team.channelId);
    await expect(g.page.getByRole("link", { name: "Browse channels" })).toHaveCount(0);
    await expect(g.page.getByRole("button", { name: "Create channel" })).toHaveCount(0);
    const response = await g.page.goto(`/w/${team.tenant.workspaceId}/channels`);
    expect(response?.status()).toBe(404);
    await g.context.close();
  });
});

test.describe("accessibility", () => {
  test("the message list is a polite log; a new message never takes focus from the composer", async ({
    browser,
  }) => {
    const { team, a } = await pair(browser, "log");
    const list = a.page.getByRole("log", { name: "Messages" });
    await expect(list).toHaveAttribute("aria-live", "polite");
    await composer(a.page).fill("half a thought");
    await expect(composer(a.page)).toBeFocused();
    await sendAs(team.members[0]!.client, team.channelId, "interrupting");
    await expect(messages(a.page)).toHaveCount(1);
    await expect(composer(a.page)).toBeFocused();
    await expect(composer(a.page)).toHaveValue("half a thought");

    // Every control of a message is reachable from the keyboard, with a visible focus ring.
    await composer(a.page).fill("");
    await say(a.page, "mine");
    await expect(messages(a.page)).toHaveCount(2);
    const actions = a.page.getByRole("button", { name: /^Actions for message/ }).last();
    await actions.focus();
    await expect(actions).toBeFocused();
    const ring = await actions.evaluate((element) => {
      const style = getComputedStyle(element);
      return `${style.outlineStyle} ${style.outlineWidth} ${style.boxShadow}`;
    });
    expect(ring).not.toBe("none 0px none");
    await a.page.keyboard.press("Enter");
    await expect(a.page.getByRole("menuitem", { name: "Edit message" })).toBeFocused();
    await a.context.close();
  });

  for (const theme of ["light", "dark"] as const) {
    test(`conversation, dialogs, mention list and channel browser have no serious axe violations (${theme})`, async ({
      browser,
    }) => {
      const team = await createTeam(2, { label: `axe-${theme}` });
      const reader = team.members[0]!;
      const context = await browser.newContext({
        baseURL: MAIN_URL,
        colorScheme: theme,
        extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
      });
      const signedIn = await context.request.post("/api/auth/sign-in/email", {
        headers: { Origin: MAIN_URL },
        data: { email: reader.account.email, password: reader.account.password },
      });
      expect(signedIn.status()).toBe(200);
      const page = await context.newPage();

      // A conversation with a mention, an edit, a tombstone, a link, a list and
      // code; unread and mention badges on another one in the sidebar.
      await sendAs(
        team.owner.client,
        team.channelId,
        `Hello <@${reader.userId}>, see https://example.com and \`code\``,
      );
      const edited = await sendAs(team.owner.client, team.channelId, "to be edited");
      await team.owner.client.patch(
        `/api/v1/conversations/${team.channelId}/messages/${edited.id}`,
        { data: { body: "- one\n- two\n\n> quoted\n\n```\nblock\n```" } },
      );
      const gone = await sendAs(team.owner.client, team.channelId, "to be deleted");
      await team.owner.client.delete(`/api/v1/conversations/${team.channelId}/messages/${gone.id}`);
      await sendAs(reader.client, team.channelId, "my own message");
      await sendAs(team.owner.client, team.generalId, `Unread, and a mention: <@${reader.userId}>`);
      await seedMessages(team.generalId, team.owner.userId, 120, "unread");

      await openConversation(page, team, team.channelId);
      await expect(messages(page)).toHaveCount(4);
      await expect(sidebarLink(page, "general").getByTestId("unread-badge")).toHaveText("99+");
      await expect(sidebarLink(page, "general").getByTestId("mention-badge")).toHaveText("@1");
      expect(await seriousViolations(page), "conversation").toEqual([]);

      // Pending and failed rows.
      await page.route("**/api/v1/conversations/*/messages", (route) =>
        route.request().method() === "POST" ? route.abort("connectionfailed") : route.continue(),
      );
      await say(page, "this one will not go");
      await expect(page.getByTestId("pending-message")).toHaveCount(1);
      expect(await seriousViolations(page), "pending").toEqual([]);
      await expect(page.getByRole("button", { name: "Retry" })).toBeVisible({ timeout: 30_000 });
      expect(await seriousViolations(page), "failed").toEqual([]);
      await page.getByRole("button", { name: "Discard" }).click();
      await page.unroute("**/api/v1/conversations/*/messages");

      // Mention list, inline edit, message menu, confirmation.
      await composer(page).fill("@E2E");
      await expect(page.getByRole("listbox", { name: "People to mention" })).toBeVisible();
      expect(await seriousViolations(page), "mention list").toEqual([]);
      await composer(page).fill("");
      await composer(page).press("ArrowUp");
      await expect(page.getByRole("textbox", { name: "Edit message" })).toBeVisible();
      expect(await seriousViolations(page), "inline edit").toEqual([]);
      await page.keyboard.press("Escape");
      await page
        .getByRole("button", { name: /^Actions for message/ })
        .last()
        .click();
      await expect(page.getByRole("menu")).toBeVisible();
      expect(await seriousViolations(page), "message menu").toEqual([]);
      await page.getByRole("menuitem", { name: "Delete message…" }).click();
      await expect(page.getByRole("dialog", { name: "Delete this message?" })).toBeVisible();
      expect(await seriousViolations(page), "delete confirmation").toEqual([]);
      await page.keyboard.press("Escape");

      // Dialogs.
      await settingsButton(page).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      expect(await seriousViolations(page), "channel settings").toEqual([]);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Create channel" }).click();
      await expect(page.getByRole("dialog", { name: "Create a channel" })).toBeVisible();
      expect(await seriousViolations(page), "create channel").toEqual([]);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "New message" }).click();
      await expect(page.getByRole("dialog", { name: "New message" })).toBeVisible();
      await expect(page.getByRole("group", { name: "People" }).getByRole("checkbox")).toHaveCount(
        2,
      );
      expect(await seriousViolations(page), "new message").toEqual([]);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /Workspace menu/ }).click();
      await expect(page.getByRole("menu")).toBeVisible();
      expect(await seriousViolations(page), "workspace menu").toEqual([]);
      await page.keyboard.press("Escape");

      // The connection line, the channel browser and the neutral state.
      await context.setOffline(true);
      await expect(page.getByTestId("connection-status")).toContainText(/offline/i);
      expect(await seriousViolations(page), "offline line").toEqual([]);
      await context.setOffline(false);
      await page.goto(`/w/${team.tenant.workspaceId}/channels`);
      await expect(page.getByRole("list", { name: "Public channels" })).toBeVisible();
      expect(await seriousViolations(page), "channel browser").toEqual([]);
      await page.goto(conversationUrl(team, "01900000-0000-7000-8000-000000000000"));
      await expect(page.getByTestId("conversation-gone")).toBeVisible();
      expect(await seriousViolations(page), "gone").toEqual([]);
      await context.close();
    });
  }
});

test.describe("narrow screens and states", () => {
  test("works at 360 px: no sideways scrolling, the composer stays on screen, and the drawer holds the conversations", async ({
    browser,
  }) => {
    const team = await createTeam(0, { label: "narrow" });
    await seedMessages(team.channelId, team.owner.userId, 60, "a rather long message that wraps");
    await sendAs(
      team.owner.client,
      team.channelId,
      `averyveryverylongwordwithoutanyspaces${"x".repeat(120)} https://example.com/${"path/".repeat(30)}`,
    );
    const context = await browser.newContext({
      baseURL: MAIN_URL,
      viewport: { width: 360, height: 740 },
      hasTouch: true,
      extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
    });
    const signedIn = await context.request.post("/api/auth/sign-in/email", {
      headers: { Origin: MAIN_URL },
      data: { email: team.owner.account.email, password: team.owner.account.password },
    });
    expect(signedIn.status()).toBe(200);
    const page = await context.newPage();
    const overflow = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );

    await openConversation(page, team, team.channelId);
    expect(await overflow()).toBeLessThanOrEqual(0);
    await expect(composer(page)).toBeInViewport();
    await expect(messages(page).last()).toBeInViewport();
    // The page itself does not scroll: only the list does.
    expect(
      await page.evaluate(
        () => document.documentElement.scrollHeight - document.documentElement.clientHeight,
      ),
    ).toBeLessThanOrEqual(0);

    await page.getByRole("button", { name: "Open navigation" }).click();
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    await expect(drawer.getByRole("link", { name: /^general/ })).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Create channel" })).toBeVisible();
    await drawer.getByRole("link", { name: /^general/ }).click();
    await expect(drawer).toBeHidden();
    await expect(page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();
    expect(await overflow()).toBeLessThanOrEqual(0);

    await page.goto(`/w/${team.tenant.workspaceId}/channels`);
    await expect(page.getByRole("list", { name: "Public channels" })).toBeVisible();
    expect(await overflow()).toBeLessThanOrEqual(0);
    await page.getByRole("button", { name: "Create channel" }).click();
    await expect(page.getByRole("dialog", { name: "Create a channel" })).toBeVisible();
    expect(await overflow()).toBeLessThanOrEqual(0);
    await context.close();
  });

  test("loading failures are shown with a way to try again", async ({ browser }) => {
    const team = await createTeam(0, { label: "errors" });
    await sendAs(team.owner.client, team.channelId, "it loads in the end");
    const context = await contextFor(browser, team.owner);
    const page = await context.newPage();

    // The conversation cannot be loaded.
    let failing = true;
    await page.route(`**/api/v1/conversations/${team.channelId}/messages*`, (route) =>
      failing
        ? route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({
              error: { code: "INTERNAL", message: "Something went wrong.", requestId: "test" },
            }),
          })
        : route.continue(),
    );
    await page.goto(conversationUrl(team, team.channelId));
    await expect(
      page.getByRole("heading", { name: "Could not load this conversation" }),
    ).toBeVisible();
    failing = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(messages(page)).toHaveCount(1);

    // The channel browser cannot be loaded.
    let browsing = false;
    await page.route(`**/api/v1/workspaces/${team.tenant.workspaceId}/channels*`, (route) =>
      browsing ? route.continue() : route.abort("connectionfailed"),
    );
    await page.goto(`/w/${team.tenant.workspaceId}/channels`);
    await expect(page.getByRole("heading", { name: "Could not load channels" })).toBeVisible();
    browsing = true;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("list", { name: "Public channels" })).toBeVisible();
    await page.getByLabel("Search channels").fill("zzz-nothing");
    await expect(page.getByRole("heading", { name: "No channel matches" })).toBeVisible();
    await context.close();
  });
});
