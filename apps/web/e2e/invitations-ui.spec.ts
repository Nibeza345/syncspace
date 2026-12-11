import { readFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
  browserContext,
  newAccount,
  type Account,
  signedInUser,
  uniqueIp,
  uniqueSlug,
} from "./support/clients";
import { findInDatabase } from "./support/db";
import { LOG_DIR, MAIN_URL } from "./support/server";

const ORIGIN = { headers: { Origin: MAIN_URL } };
const STORAGE_KEY = "syncspace-invitation";

async function signUpIn(context: BrowserContext, account: Account): Promise<string> {
  const response = await context.request.post("/api/auth/sign-up/email", {
    ...ORIGIN,
    data: account,
  });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { user: { id: string } }).user.id;
}

async function ownerWithWorkspace(browser: Browser, workspaceName = "Design") {
  const context = await browserContext(browser);
  const account = { ...newAccount("inv-owner"), name: "Olive Owner" };
  await signUpIn(context, account);
  const response = await context.request.post("/api/v1/organizations", {
    ...ORIGIN,
    data: { name: "Northwind", slug: uniqueSlug(), workspaceName },
  });
  const { data } = await response.json();
  return { context, account, workspaceId: data.workspace.id as string };
}

/** Creates an invitation through the members page and returns the link shown once. */
async function inviteThroughUi(page: Page, workspaceId: string, maxUses = "1"): Promise<string> {
  await page.goto(`/w/${workspaceId}/members`);
  await page.getByRole("button", { name: "Invite people" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Maximum uses").fill(maxUses);
  await dialog.getByRole("button", { name: "Create link" }).click();
  const linkField = dialog.getByLabel("Invitation link");
  await expect(linkField).toBeVisible();
  await expect(dialog).toContainText("This is the only time the link is shown");
  const link = await linkField.inputValue();
  expect(link).toMatch(new RegExp(`^${MAIN_URL}/invite#[A-Za-z0-9_-]{43}$`));
  await dialog.getByRole("button", { name: "Done" }).click();
  return link;
}

/** Records every request URL a context makes. */
function recordRequests(context: BrowserContext): string[] {
  const urls: string[] = [];
  context.on("request", (request) => urls.push(request.url()));
  return urls;
}

test.describe("journey J2: joining through an invitation link (M2 criterion 1)", () => {
  for (const variant of ["new visitor signs up", "existing account signs in"] as const) {
    test(`${variant}`, async ({ browser }) => {
      const owner = await ownerWithWorkspace(browser);
      const ownerPage = await owner.context.newPage();
      const link = await inviteThroughUi(ownerPage, owner.workspaceId);
      const credential = link.split("#")[1] ?? "";

      const visitor = await browserContext(browser);
      const requests = recordRequests(visitor);
      const account = { ...newAccount("joiner"), name: `Joiner ${uniqueSlug("j")}` };
      if (variant === "existing account signs in") {
        // The account exists, but this browser is signed out.
        const elsewhere = await browserContext(browser);
        await signUpIn(elsewhere, account);
        await elsewhere.close();
      }
      const page = await visitor.newPage();
      // Record the address at the first DOMContentLoaded: the inline script
      // must have removed the fragment by then, before hydration.
      await page.addInitScript(() => {
        document.addEventListener(
          "DOMContentLoaded",
          () => {
            (window as unknown as { hrefAtDcl?: string }).hrefAtDcl ??= window.location.href;
          },
          { once: true },
        );
      });
      await page.goto(link, { waitUntil: "domcontentloaded" });
      expect(
        await page.evaluate(() => (window as unknown as { hrefAtDcl?: string }).hrefAtDcl),
      ).toBe(`${MAIN_URL}/invite`);
      await expect(page.getByRole("heading", { name: "You have been invited" })).toBeVisible();
      // The fragment is gone from the address bar; the credential sits in sessionStorage.
      expect(page.url()).toBe(`${MAIN_URL}/invite`);
      expect(await page.evaluate((key) => sessionStorage.getItem(key), STORAGE_KEY)).toBe(
        credential,
      );

      if (variant === "new visitor signs up") {
        await page.getByRole("link", { name: "Create an account" }).click();
        await expect(page).toHaveURL(/\/sign-up\?next=\/invite$/);
        await page.getByLabel("Name").fill(account.name);
        await page.getByLabel("Email").fill(account.email);
        await page.getByLabel("Password").fill(account.password);
        await page.getByRole("button", { name: "Create account" }).click();
      } else {
        await page.getByRole("link", { name: "Sign in" }).click();
        await expect(page).toHaveURL(/\/sign-in\?next=\/invite$/);
        await page.getByLabel("Email").fill(account.email);
        await page.getByLabel("Password").fill(account.password);
        await page.getByRole("button", { name: "Sign in" }).click();
      }
      // Back on /invite, continuing from sessionStorage without retyping.
      await expect(page).toHaveURL(`${MAIN_URL}/invite`);
      await expect(page.getByRole("heading", { name: "Join Design" })).toBeVisible();
      await page.getByRole("button", { name: "Join workspace" }).click();
      // The new member lands in the workspace's default channel.
      await expect(page).toHaveURL(new RegExp(`/w/${owner.workspaceId}/c/`));
      await expect(page.getByRole("button", { name: /Workspace menu/ })).toContainText("Design");
      await expect(page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();
      expect(await page.evaluate((key) => sessionStorage.getItem(key), STORAGE_KEY)).toBeNull();

      // The owner sees the new member after a reload.
      await ownerPage.goto(`/w/${owner.workspaceId}/members`);
      await expect(ownerPage.getByRole("list", { name: "Members" })).toContainText(account.name);

      // The credential never travelled in a URL (M2 criterion 8).
      expect(requests.length).toBeGreaterThan(5);
      for (const url of requests) expect(url, url).not.toContain(credential);
      // Nor is it anywhere in the database (only its hash), or in the server log.
      expect(await findInDatabase(credential)).toEqual([]);
      const log = readFileSync(join(LOG_DIR, "main.log"), "utf8");
      expect(log).not.toContain(credential);
      await Promise.all([owner.context.close(), visitor.close()]);
    });
  }
});

test.describe("the /invite page", () => {
  test("an invalid link shows one neutral message and clears the stored credential", async ({
    browser,
  }) => {
    const context = await browserContext(browser);
    await signUpIn(context, newAccount("inv-invalid"));
    const page = await context.newPage();
    await page.goto(`/invite#${"A".repeat(43)}`);
    await expect(
      page.getByRole("heading", { name: "This invitation cannot be used" }),
    ).toBeVisible();
    await expect(
      page.getByText("This invitation link is not valid.", { exact: false }),
    ).toBeVisible();
    expect(await page.evaluate((key) => sessionStorage.getItem(key), STORAGE_KEY)).toBeNull();
    expect(page.url()).toBe(`${MAIN_URL}/invite`);
    await context.close();
  });

  test("a member opening a link is told so and keeps the use", async ({ browser }) => {
    const owner = await ownerWithWorkspace(browser);
    const page = await owner.context.newPage();
    const link = await inviteThroughUi(page, owner.workspaceId);
    await page.goto(link);
    await expect(page.getByRole("heading", { name: "You are already a member" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open the workspace" })).toHaveAttribute(
      "href",
      `/w/${owner.workspaceId}`,
    );
    await page.goto(`/w/${owner.workspaceId}/invitations`);
    await expect(page.getByRole("list", { name: "Invitations" })).toContainText("0 of 1 use");
    await owner.context.close();
  });

  test("signing out clears a pending invitation", async ({ browser }) => {
    const owner = await ownerWithWorkspace(browser);
    const ownerPage = await owner.context.newPage();
    const link = await inviteThroughUi(ownerPage, owner.workspaceId);
    const context = await browserContext(browser);
    const account = newAccount("inv-signout");
    await signUpIn(context, account);
    const page = await context.newPage();
    await page.goto(link);
    await expect(page.getByRole("button", { name: "Join workspace" })).toBeVisible();
    await page.goto("/home");
    await page.getByRole("button", { name: account.name }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/sign-in$/);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), STORAGE_KEY)).toBeNull();
    await Promise.all([owner.context.close(), context.close()]);
  });

  test("works from 360 px", async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: MAIN_URL,
      viewport: { width: 360, height: 740 },
      extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
    });
    const page = await context.newPage();
    await page.goto(`/invite#${"B".repeat(43)}`);
    await expect(page.getByRole("heading", { name: "You have been invited" })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await context.close();
  });
});

test.describe("the invitations tab", () => {
  test("lists invitations and revokes one after confirmation; the member who joined stays", async ({
    browser,
  }) => {
    const owner = await ownerWithWorkspace(browser);
    const page = await owner.context.newPage();
    const link = await inviteThroughUi(page, owner.workspaceId, "2");
    const joiner = await signedInUser("inv-tab-joiner");
    const accepted = await joiner.client.post("/api/v1/invitations/accept", {
      data: { token: link.split("#")[1] },
    });
    expect(accepted.status()).toBe(200);

    await page.goto(`/w/${owner.workspaceId}/members`);
    await page
      .getByRole("navigation", { name: "People" })
      .getByRole("link", { name: "Invitations" })
      .click();
    const list = page.getByRole("list", { name: "Invitations" });
    await expect(list.getByRole("listitem")).toHaveCount(1);
    await expect(list).toContainText("1 of 2 uses");
    await expect(list).toContainText("Created by Olive Owner");
    await expect(list).toContainText("Active");
    await list.getByRole("button", { name: /^Revoke the invitation/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
    await expect(list).toContainText("Revoked");
    expect((await joiner.client.get(`/api/v1/workspaces/${owner.workspaceId}`)).status()).toBe(200);
    await owner.context.close();
  });

  test("members see neither the tab nor the invite button", async ({ browser }) => {
    const owner = await ownerWithWorkspace(browser);
    const page = await owner.context.newPage();
    const link = await inviteThroughUi(page, owner.workspaceId);
    const context = await browserContext(browser);
    await signUpIn(context, newAccount("inv-plain"));
    expect(
      (
        await context.request.post("/api/v1/invitations/accept", {
          ...ORIGIN,
          data: { token: link.split("#")[1] },
        })
      ).status(),
    ).toBe(200);
    const memberPage = await context.newPage();
    await memberPage.goto(`/w/${owner.workspaceId}/members`);
    await expect(memberPage.getByRole("heading", { name: "Members" })).toBeVisible();
    await expect(memberPage.getByRole("button", { name: "Invite people" })).toHaveCount(0);
    await expect(memberPage.getByRole("navigation", { name: "People" })).toHaveCount(0);
    await Promise.all([owner.context.close(), context.close()]);
  });

  test("the invite dialog works from the keyboard", async ({ browser }) => {
    const owner = await ownerWithWorkspace(browser);
    const page = await owner.context.newPage();
    await page.goto(`/w/${owner.workspaceId}/members`);
    const invite = page.getByRole("button", { name: "Invite people" });
    await invite.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    // Arrow keys move between the expiry options; Enter in the form submits it.
    await dialog.getByRole("radio", { name: "7 days" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("radio", { name: "30 days" })).toBeChecked();
    await dialog.getByLabel("Maximum uses").focus();
    await page.keyboard.press("Enter");
    await expect(dialog.getByLabel("Invitation link")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(invite).toBeFocused();
    await owner.context.close();
  });
});

async function seriousViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  return results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

test.describe("accessibility of the invitation screens", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`invite page signed out, preview, dialog with a link and the tab (${theme})`, async ({
      browser,
    }) => {
      const owner = await ownerWithWorkspace(browser);
      const ownerPage = await owner.context.newPage();
      const link = await inviteThroughUi(ownerPage, owner.workspaceId, "3");

      const signedOut = await browser.newContext({
        baseURL: MAIN_URL,
        colorScheme: theme,
        extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
      });
      const outPage = await signedOut.newPage();
      await outPage.goto(link);
      await expect(outPage.getByRole("heading", { name: "You have been invited" })).toBeVisible();
      expect(await seriousViolations(outPage), "signed out").toEqual([]);
      await signedOut.close();

      const visitor = await browser.newContext({
        baseURL: MAIN_URL,
        colorScheme: theme,
        extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
      });
      await signUpIn(visitor, newAccount(`axe-inv-${theme}`));
      const visitorPage = await visitor.newPage();
      await visitorPage.goto(link);
      await expect(visitorPage.getByRole("button", { name: "Join workspace" })).toBeVisible();
      expect(await seriousViolations(visitorPage), "preview").toEqual([]);
      await visitor.close();

      const themed = await browser.newContext({
        baseURL: MAIN_URL,
        colorScheme: theme,
        storageState: await owner.context.storageState(),
        extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
      });
      const page = await themed.newPage();
      await page.goto(`/w/${owner.workspaceId}/invitations`);
      await expect(page.getByRole("list", { name: "Invitations" })).toBeVisible();
      expect(await seriousViolations(page), "invitations tab").toEqual([]);
      await page.getByRole("button", { name: "Invite people" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Create link" }).click();
      await expect(page.getByRole("dialog").getByLabel("Invitation link")).toBeVisible();
      expect(await seriousViolations(page), "dialog with link").toEqual([]);
      await Promise.all([themed.close(), owner.context.close()]);
    });
  }
});
