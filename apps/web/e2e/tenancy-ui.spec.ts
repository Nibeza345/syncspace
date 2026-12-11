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
import { seedMember } from "./support/db";
import { MAIN_URL } from "./support/server";

const ORIGIN = { headers: { Origin: MAIN_URL } };

async function signUpIn(context: BrowserContext, account: Account): Promise<string> {
  const response = await context.request.post("/api/auth/sign-up/email", {
    ...ORIGIN,
    data: account,
  });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { user: { id: string } }).user.id;
}

async function createOrgIn(context: BrowserContext, name = "Northwind", workspaceName = "Design") {
  const response = await context.request.post("/api/v1/organizations", {
    ...ORIGIN,
    data: { name, slug: uniqueSlug(), workspaceName },
  });
  expect(response.status()).toBe(201);
  const { data } = await response.json();
  return {
    organizationId: data.organization.id as string,
    workspaceId: data.workspace.id as string,
  };
}

/** Presses Tab until `target` has focus: proves it is reachable by keyboard. */
async function tabTo(page: Page, target: ReturnType<Page["locator"]>, maxPresses = 40) {
  for (let press = 0; press < maxPresses; press += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error("element not reachable with Tab");
}

async function seriousViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  return results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
}

test.describe("onboarding and the workspace shell", () => {
  test("sign up, create an organization, land in the shell and switch workspaces, keyboard only", async ({
    browser,
  }) => {
    const context = await browserContext(browser);
    const page = await context.newPage();
    await signUpIn(context, newAccount("onboard"));

    await page.goto("/home");
    await expect(
      page.getByRole("heading", { name: "You are not in a workspace yet" }),
    ).toBeVisible();
    await tabTo(page, page.getByRole("link", { name: "Create an organization" }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/onboarding$/);

    await tabTo(page, page.getByLabel("Organization name"));
    await page.keyboard.type(`Keyboard Org ${uniqueSlug("k")}`);
    await expect(page.getByRole("status").filter({ hasText: "Available." })).toBeVisible();
    await tabTo(page, page.getByLabel("First workspace"));
    await page.keyboard.press("Control+A");
    await page.keyboard.type("Alpha");
    await page.keyboard.press("Enter");
    // The new workspace opens on its default channel.
    await expect(page).toHaveURL(/\/w\/[0-9a-f-]{36}\/c\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();
    const switcher = page.getByRole("button", { name: /Workspace menu/ });
    await expect(switcher).toContainText("Alpha");
    const alphaId = new URL(page.url()).pathname.split("/")[2] ?? "";

    // A second workspace in the same organization.
    const me = await (await context.request.get("/api/v1/me")).json();
    const organizationId = me.data.organizations[0].id as string;
    const created = await context.request.post(
      `/api/v1/organizations/${organizationId}/workspaces`,
      {
        ...ORIGIN,
        data: { name: "Beta", slug: "beta" },
      },
    );
    expect(created.status()).toBe(201);
    const betaId = (await created.json()).data.id as string;
    await page.reload();

    // Switch with the keyboard: open the switcher, arrow to Beta, Enter.
    await tabTo(page, switcher);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    const beta = page.getByRole("menuitem", { name: "Beta" });
    for (
      let i = 0;
      i < 12 && !(await beta.evaluate((el) => el === document.activeElement));
      i += 1
    ) {
      await page.keyboard.press("ArrowDown");
    }
    await expect(beta).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/w/${betaId}/c/`));
    await expect(switcher).toContainText("Beta");

    // The last workspace is remembered.
    await expect
      .poll(
        async () =>
          (await context.cookies()).find((c) => c.name === "syncspace-last-workspace")?.value,
      )
      .toBe(betaId);
    await page.goto("/home");
    await expect(page).toHaveURL(new RegExp(`/w/${betaId}/c/`));
    await page.goto(`/w/${alphaId}`);
    // The shell records the workspace once it has hydrated.
    await expect
      .poll(
        async () =>
          (await context.cookies()).find((c) => c.name === "syncspace-last-workspace")?.value,
      )
      .toBe(alphaId);
    await page.goto("/home");
    await expect(page).toHaveURL(new RegExp(`/w/${alphaId}/c/`));
    await context.close();
  });

  test("works from 360 px: the sidebar becomes a drawer", async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: MAIN_URL,
      viewport: { width: 360, height: 740 },
      extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
    });
    await signUpIn(context, newAccount("narrow"));
    const { workspaceId } = await createOrgIn(context);
    const page = await context.newPage();
    for (const path of [
      `/w/${workspaceId}`,
      `/w/${workspaceId}/members`,
      `/w/${workspaceId}/settings`,
    ]) {
      await page.goto(path);
      await expect(page.locator("h1")).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, path).toBeLessThanOrEqual(0);
    }
    await page.getByRole("button", { name: "Open navigation" }).click();
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    await expect(drawer).toBeVisible();
    // The conversations are in the drawer, and the workspace menu leads to the other pages.
    await expect(drawer.getByRole("link", { name: /^general/ })).toBeVisible();
    await drawer.getByRole("button", { name: /Workspace menu/ }).click();
    await page.getByRole("menuitem", { name: "Members" }).click();
    await expect(page).toHaveURL(/\/members$/);
    await expect(drawer).toBeHidden();
    await context.close();
  });
});

test.describe("members", () => {
  test("an owner promotes a seeded member to admin; the admin sees no controls on owners and the API refuses", async ({
    browser,
  }) => {
    const ownerContext = await browserContext(browser);
    const ownerAccount = { ...newAccount("owner"), name: "Olive Owner" };
    const ownerId = await signUpIn(ownerContext, ownerAccount);
    const { organizationId, workspaceId } = await createOrgIn(ownerContext);
    const member = await signedInUser("member");
    await seedMember(organizationId, workspaceId, member.userId, "member");
    const memberName = member.account.name;

    const page = await ownerContext.newPage();
    await page.goto(`/w/${workspaceId}/members`);
    const list = page.getByRole("list", { name: "Members" });
    await expect(list.getByRole("listitem")).toHaveCount(2);
    await page.getByRole("button", { name: `Actions for ${memberName}` }).click();
    await page.getByRole("menuitem", { name: "Change role…" }).click();
    const dialog = page.getByRole("dialog", { name: `Change ${memberName}'s role` });
    await dialog.getByRole("radio", { name: /^Admin/ }).check();
    await dialog.getByRole("button", { name: "Change role" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(`${memberName} is now admin`, { exact: true })).toBeVisible();
    await expect(list.getByRole("listitem").filter({ hasText: memberName })).toContainText("Admin");

    // The new admin: no actions on the owner; the server refuses anyway.
    const adminContext = await browserContext(browser);
    await adminContext.request.post("/api/auth/sign-in/email", {
      ...ORIGIN,
      data: { email: member.account.email, password: member.account.password },
    });
    const adminPage = await adminContext.newPage();
    await adminPage.goto(`/w/${workspaceId}/members`);
    await expect(
      adminPage.getByRole("list", { name: "Members" }).getByRole("listitem"),
    ).toHaveCount(2);
    await expect(adminPage.getByRole("button", { name: "Actions for Olive Owner" })).toHaveCount(0);
    await adminPage.getByRole("button", { name: /Workspace menu/ }).click();
    await expect(adminPage.getByRole("menuitem", { name: "Audit log" })).toBeVisible();
    await expect(adminPage.getByRole("menuitem", { name: "Workspace settings" })).toHaveCount(0);
    await adminPage.keyboard.press("Escape");
    const refused = await adminContext.request.patch(
      `/api/v1/workspaces/${workspaceId}/members/${ownerId}`,
      { ...ORIGIN, data: { role: "member" } },
    );
    expect(refused.status()).toBe(403);
    await Promise.all([ownerContext.close(), adminContext.close()]);
  });

  test("a removed member's open page shows not found on the next navigation", async ({
    browser,
  }) => {
    const ownerContext = await browserContext(browser);
    await signUpIn(ownerContext, newAccount("rm-owner"));
    const { organizationId, workspaceId } = await createOrgIn(ownerContext);
    const memberContext = await browserContext(browser);
    const memberId = await signUpIn(memberContext, newAccount("rm-member"));
    await seedMember(organizationId, workspaceId, memberId, "member");
    const memberPage = await memberContext.newPage();
    await memberPage.goto(`/w/${workspaceId}/members`);
    await expect(memberPage.getByRole("heading", { name: "Members" })).toBeVisible();

    const removed = await ownerContext.request.delete(
      `/api/v1/workspaces/${workspaceId}/members/${memberId}`,
      ORIGIN,
    );
    expect(removed.status()).toBe(204);
    // Since M3c the open page hears `workspace.access_revoked` and leaves the
    // workspace by itself; wait for that so it cannot abort the navigation below.
    await memberPage.waitForURL((url) => !url.pathname.startsWith(`/w/${workspaceId}`));
    const response = await memberPage.goto(`/w/${workspaceId}`);
    expect(response?.status()).toBe(404);
    await Promise.all([ownerContext.close(), memberContext.close()]);
  });
});

test.describe("settings and claim", () => {
  test("an owner renames the workspace and deletes it with a typed confirmation", async ({
    browser,
  }) => {
    const context = await browserContext(browser);
    await signUpIn(context, newAccount("settings"));
    const { workspaceId } = await createOrgIn(context, "Acme", "Old Name");
    const page = await context.newPage();
    await page.goto(`/w/${workspaceId}/settings`);
    await page.getByLabel("Workspace name").fill("New Name");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Settings saved", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /Workspace menu/ })).toContainText("New Name");

    await page.getByRole("button", { name: "Delete workspace…" }).click();
    const dialog = page.getByRole("dialog", { name: "Delete New Name?" });
    const confirm = dialog.getByRole("button", { name: "Delete" });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel("Type “New Name” to confirm").fill("New Name");
    await confirm.click();
    await expect(page).toHaveURL(/\/home$/);
    expect((await context.request.get(`/api/v1/workspaces/${workspaceId}`)).status()).toBe(404);
    await context.close();
  });

  test("an organization owner claims a workspace they had not joined; the audit log shows it", async ({
    browser,
  }) => {
    const context = await browserContext(browser);
    await signUpIn(context, newAccount("claim"));
    const { organizationId } = await createOrgIn(context, "Claimco", "Main");
    // A workspace owned by someone else.
    const other = await signedInUser("other-owner");
    const created = await context.request.post(
      `/api/v1/organizations/${organizationId}/workspaces`,
      {
        ...ORIGIN,
        data: { name: "Hidden", slug: "hidden" },
      },
    );
    const hiddenId = (await created.json()).data.id as string;
    await seedMember(organizationId, hiddenId, other.userId, "owner");
    expect(
      (await context.request.post(`/api/v1/workspaces/${hiddenId}/leave`, ORIGIN)).status(),
    ).toBe(204);
    expect((await context.request.get(`/api/v1/workspaces/${hiddenId}`)).status()).toBe(404);

    const page = await context.newPage();
    await page.goto(`/o/${organizationId}/settings`);
    const row = page
      .getByRole("list", { name: "Workspaces" })
      .getByRole("listitem")
      .filter({ hasText: "Hidden" });
    await expect(row).toContainText("Not joined");
    await row.getByRole("button", { name: "Claim ownership…" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Claim ownership" }).click();
    await expect(row).toContainText("Owner");
    await row.getByRole("link", { name: "Open" }).click();
    await expect(page).toHaveURL(new RegExp(`/w/${hiddenId}`));
    await expect(page.getByRole("button", { name: /Workspace menu/ })).toContainText("Hidden");
    await page.goto(`/w/${hiddenId}/audit`);
    await expect(page.getByRole("list", { name: "Audit entries" })).toContainText(
      "You claimed ownership of the workspace",
    );
    await context.close();
  });
});

test.describe("accessibility of the tenancy screens", () => {
  for (const theme of ["light", "dark"] as const) {
    test.describe(`${theme} theme`, () => {
      // One signed-in owner with a seeded member, shared by the cases below;
      // each case is one page or one open overlay.
      let storageState: Awaited<ReturnType<BrowserContext["storageState"]>>;
      let organizationId: string;
      let workspaceId: string;
      let memberName: string;
      const ip = uniqueIp();

      test.beforeAll(async ({ browser }) => {
        const context = await browser.newContext({
          baseURL: MAIN_URL,
          extraHTTPHeaders: { "X-Forwarded-For": ip },
        });
        await signUpIn(context, newAccount(`axe-tenancy-${theme}`));
        ({ organizationId, workspaceId } = await createOrgIn(context));
        const member = await signedInUser(`axe-member-${theme}`);
        memberName = member.account.name;
        await seedMember(organizationId, workspaceId, member.userId, "member");
        storageState = await context.storageState();
        await context.close();
      });

      async function open(browser: Browser, path: () => string) {
        const context = await browser.newContext({
          baseURL: MAIN_URL,
          colorScheme: theme,
          storageState,
          extraHTTPHeaders: { "X-Forwarded-For": ip },
        });
        const page = await context.newPage();
        await page.goto(path());
        await expect(page.locator("h1")).toBeVisible();
        await page.waitForLoadState("networkidle");
        return { context, page };
      }

      const pages: [string, () => string][] = [
        ["onboarding", () => "/onboarding"],
        ["workspace overview", () => `/w/${workspaceId}`],
        ["members", () => `/w/${workspaceId}/members`],
        ["workspace settings", () => `/w/${workspaceId}/settings`],
        ["audit log", () => `/w/${workspaceId}/audit`],
        ["organization settings", () => `/o/${organizationId}/settings`],
      ];
      for (const [label, path] of pages) {
        test(`${label}: no serious violations`, async ({ browser }) => {
          const { context, page } = await open(browser, path);
          expect(await seriousViolations(page), `${path()} (${theme})`).toEqual([]);
          await context.close();
        });
      }

      test("role dialog open: no serious violations", async ({ browser }) => {
        const { context, page } = await open(browser, () => `/w/${workspaceId}/members`);
        await page.getByRole("button", { name: `Actions for ${memberName}` }).click();
        await page.getByRole("menuitem", { name: "Change role…" }).click();
        await expect(page.getByRole("dialog")).toBeVisible();
        expect(await seriousViolations(page)).toEqual([]);
        await context.close();
      });

      test("workspace switcher open: no serious violations", async ({ browser }) => {
        const { context, page } = await open(browser, () => `/w/${workspaceId}`);
        await page.getByRole("button", { name: /Workspace menu/ }).click();
        await expect(page.getByRole("menu")).toBeVisible();
        expect(await seriousViolations(page)).toEqual([]);
        await context.close();
      });
    });
  }
});
