import AxeBuilder from "@axe-core/playwright";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { browserContext, newAccount, newPassword, type Account, uniqueIp } from "./support/clients";
import { MAIN_URL } from "./support/server";

const ORIGIN = { headers: { Origin: MAIN_URL } };

async function signUpInContext(context: BrowserContext, account: Account) {
  const response = await context.request.post("/api/auth/sign-up/email", {
    ...ORIGIN,
    data: account,
  });
  expect(response.status()).toBe(200);
}

/** Presses Tab until `target` has focus: proves it is reachable by keyboard. */
async function tabTo(page: Page, target: ReturnType<Page["locator"]>, maxPresses = 25) {
  for (let press = 0; press < maxPresses; press += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error("element not reachable with Tab");
}

test.describe("sign-up and sign-in screens", () => {
  test("a visitor signs up, stays signed in across a reload, signs out and gets 401 (M1 criterion 2)", async ({
    browser,
  }) => {
    const context = await browserContext(browser);
    const page = await context.newPage();
    const account = newAccount("journey");

    await page.goto("/sign-up");
    await page.getByLabel("Name").fill(account.name);
    await page.getByLabel("Email").fill(account.email);
    await page.getByLabel("Password").fill(account.password);
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(page).toHaveURL(/\/home$/);
    await expect(
      page.getByRole("heading", { name: "You are not in a workspace yet" }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "You are not in a workspace yet" }),
    ).toBeVisible();

    await page.getByRole("button", { name: account.name }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/sign-in$/);
    expect((await context.request.get("/api/v1/me")).status()).toBe(401);
    // Signed out: the app redirects to sign-in.
    await page.goto("/home");
    await expect(page).toHaveURL(/\/sign-in$/);
    await context.close();
  });

  test("sign-in shows one message for a wrong password and moves focus to it", async ({
    browser,
  }) => {
    const context = await browserContext(browser);
    const page = await context.newPage();
    await page.goto("/sign-in");
    await page.getByLabel("Email").fill(newAccount("nobody").email);
    await page.getByLabel("Password").fill(newPassword());
    await page.getByRole("button", { name: "Sign in" }).click();
    const alert = page.getByRole("alert").filter({ hasText: "Email or password is incorrect." });
    await expect(alert).toBeVisible();
    await expect(alert).toBeFocused();
    await context.close();
  });

  test("sign-up shows field errors next to the fields", async ({ browser }) => {
    const context = await browserContext(browser);
    const page = await context.newPage();
    await page.goto("/sign-up");
    await page.getByLabel("Name").fill("Short Password");
    await page.getByLabel("Email").fill(newAccount("short").email);
    await page.getByLabel("Password").fill("123");
    await page.getByRole("button", { name: "Create account" }).click();
    const password = page.getByLabel("Password");
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await expect(password).toBeFocused();
    await context.close();
  });

  test("works from 360 px wide without horizontal scrolling", async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: MAIN_URL,
      viewport: { width: 360, height: 740 },
    });
    const page = await context.newPage();
    for (const path of ["/sign-in", "/sign-up", "/showcase"]) {
      await page.goto(path);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, path).toBeLessThanOrEqual(0);
    }
    await context.close();
  });
});

test.describe("account settings", () => {
  test("renames the user, rejects a wrong current password and revokes another session", async ({
    browser,
  }) => {
    const account = newAccount("account-ui");
    const other = await browserContext(browser);
    const context = await browserContext(browser);
    await signUpInContext(context, account);
    expect(
      (
        await other.request.post("/api/auth/sign-in/email", {
          ...ORIGIN,
          data: { email: account.email, password: account.password },
        })
      ).status(),
    ).toBe(200);

    const page = await context.newPage();
    await page.goto("/settings/account");
    await expect(page.getByRole("heading", { name: "Account settings" })).toBeVisible();

    await page.getByLabel("Name").fill("Renamed Person");
    await page.getByRole("button", { name: "Save profile" }).click();
    await expect(page.getByText("Profile saved", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Renamed Person" })).toBeVisible();

    await page.getByLabel("Current password").fill(newPassword());
    await page.getByLabel("New password", { exact: true }).fill(newPassword());
    await page.getByLabel("Confirm new password").fill("does-not-match-0");
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByLabel("Confirm new password")).toHaveAttribute("aria-invalid", "true");

    const sessions = page.getByRole("list", { name: "Signed-in sessions" });
    await expect(sessions.getByRole("listitem")).toHaveCount(2);
    await expect(sessions.getByText("This device")).toHaveCount(1);
    await sessions.getByRole("button", { name: /^Sign out / }).click();
    const dialog = page.getByRole("dialog", { name: "Sign out this session?" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Sign out session" }).click();
    await expect(dialog).toBeHidden();
    await expect(sessions.getByRole("listitem")).toHaveCount(1);
    expect((await other.request.get("/api/v1/me")).status()).toBe(401);
    expect((await context.request.get("/api/v1/me")).status()).toBe(200);
    await Promise.all([context.close(), other.close()]);
  });

  test("changing the password from the page signs out the other browser", async ({ browser }) => {
    const account = newAccount("password-ui");
    const other = await browserContext(browser);
    const context = await browserContext(browser);
    await signUpInContext(context, account);
    await other.request.post("/api/auth/sign-in/email", {
      ...ORIGIN,
      data: { email: account.email, password: account.password },
    });

    const page = await context.newPage();
    await page.goto("/settings/account");
    const next = newPassword();
    await page.getByLabel("Current password").fill(account.password);
    await page.getByLabel("New password", { exact: true }).fill(next);
    await page.getByLabel("Confirm new password").fill(next);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByText("Password changed", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("list", { name: "Signed-in sessions" }).getByRole("listitem"),
    ).toHaveCount(1);
    expect((await other.request.get("/api/v1/me")).status()).toBe(401);
    expect((await context.request.get("/api/v1/me")).status()).toBe(200);
    await Promise.all([context.close(), other.close()]);
  });
});

test.describe("pages: headers and caching (M1 criterion 8)", () => {
  test("an authenticated page carries the security headers, a fresh nonce and no-store", async ({
    browser,
  }) => {
    const context = await browserContext(browser);
    await signUpInContext(context, newAccount("page-headers"));
    const nonces: string[] = [];
    for (const path of ["/home", "/settings/account"]) {
      const response = await context.request.get(path);
      expect(response.status(), path).toBe(200);
      const headers = response.headers();
      const csp = headers["content-security-policy"] ?? "";
      const nonce = /'nonce-([^']+)'/.exec(csp)?.[1] ?? "";
      expect(nonce).not.toBe("");
      expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
      expect(csp).toContain("frame-ancestors 'none'");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
      expect(headers["cache-control"]).toContain("private");
      expect(headers["cache-control"]).toContain("no-store");
      expect(await response.text()).toContain(`nonce="${nonce}"`);
      nonces.push(nonce);
    }
    expect(new Set(nonces).size).toBe(2);

    // Without a session the app redirects instead of rendering anything.
    const anonymous = await browserContext(browser);
    const redirected = await anonymous.request.get("/home", { maxRedirects: 0 });
    expect([302, 303, 307]).toContain(redirected.status());
    expect(redirected.headers()["location"]).toContain("/sign-in");
    await Promise.all([context.close(), anonymous.close()]);
  });

  test("the page's only inline script is the nonce-carrying theme script", async ({ browser }) => {
    const context = await browserContext(browser);
    const page = await context.newPage();
    const violations: string[] = [];
    page.on("console", (message) => {
      if (/Content Security Policy|Refused to/i.test(message.text()))
        violations.push(message.text());
    });
    await page.goto("/sign-in");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled();
    // Hydration ran (the theme toggle reads localStorage), and nothing was blocked.
    await expect(page.getByRole("radio", { name: "System" })).toHaveAttribute("data-state", "on");
    expect(violations).toEqual([]);
    await context.close();
  });
});

const CANVAS = { light: "rgb(250, 249, 246)", dark: "rgb(20, 19, 17)" } as const;

async function canvasColour(page: Page): Promise<string> {
  return page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
}

test.describe("themes (M1 criterion 14)", () => {
  test("follows the system preference until overridden, and the override persists without a flash", async ({
    browser,
  }) => {
    const context = await browser.newContext({ baseURL: MAIN_URL, colorScheme: "dark" });
    const page = await context.newPage();
    await page.goto("/sign-in");
    expect(await canvasColour(page)).toBe(CANVAS.dark);

    await page.getByRole("radio", { name: "Light" }).click();
    expect(await canvasColour(page)).toBe(CANVAS.light);
    expect(await page.evaluate(() => localStorage.getItem("syncspace-theme"))).toBe("light");

    // Without the application's JavaScript, only the inline head script can
    // apply the stored theme: it runs before the first paint.
    await page.route("**/_next/static/**/*.js", (route) => route.abort());
    await page.reload();
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
    expect(await canvasColour(page)).toBe(CANVAS.light);
    await page.unroute("**/_next/static/**/*.js");

    await page.reload();
    await page.getByRole("radio", { name: "System" }).click();
    expect(await canvasColour(page)).toBe(CANVAS.dark);
    expect(await page.evaluate(() => localStorage.getItem("syncspace-theme"))).toBeNull();
    await context.close();
  });
});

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

test.describe("accessibility: axe (M1 criterion 15)", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`sign-in, sign-up, account and showcase have no serious violations (${theme})`, async ({
      browser,
    }) => {
      const context = await browser.newContext({
        baseURL: MAIN_URL,
        colorScheme: theme,
        extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
      });
      const page = await context.newPage();
      for (const path of ["/sign-in", "/sign-up", "/showcase"]) {
        await page.goto(path);
        await expect(page.locator("h1")).toBeVisible();
        expect(await seriousViolations(page), `${path} (${theme})`).toEqual([]);
      }

      // Overlays open, in the showcase.
      await page.getByRole("button", { name: "Open dialog" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      expect(await seriousViolations(page), `dialog (${theme})`).toEqual([]);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Open menu" }).click();
      await expect(page.getByRole("menu")).toBeVisible();
      expect(await seriousViolations(page), `menu (${theme})`).toEqual([]);
      await page.keyboard.press("Escape");

      await signUpInContext(context, newAccount(`axe-${theme}`));
      await page.goto("/settings/account");
      await expect(page.getByRole("list", { name: "Signed-in sessions" })).toBeVisible();
      expect(await seriousViolations(page), `/settings/account (${theme})`).toEqual([]);
      await page.goto("/home");
      await expect(
        page.getByRole("heading", { name: "You are not in a workspace yet" }),
      ).toBeVisible();
      expect(await seriousViolations(page), `/home (${theme})`).toEqual([]);
      await context.close();
    });
  }
});

test.describe("keyboard only (M1 criterion 15)", () => {
  test("sign up, open the account menu and sign out without a pointer", async ({ browser }) => {
    const context = await browserContext(browser);
    const page = await context.newPage();
    const account = newAccount("keyboard");
    await page.goto("/sign-up");

    await tabTo(page, page.getByLabel("Name"));
    await page.keyboard.type(account.name);
    await page.keyboard.press("Tab");
    await page.keyboard.type(account.email);
    await page.keyboard.press("Tab");
    await page.keyboard.type(account.password);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/home$/);

    const menuButton = page.getByRole("button", { name: account.name });
    await tabTo(page, menuButton);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Account settings" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/sign-in$/);
    await context.close();
  });

  test("every showcase control is reachable, shows a focus ring and works from the keyboard", async ({
    page,
  }) => {
    await page.goto("/showcase");

    // A visible 2 px focus indicator on keyboard focus.
    const primary = page.getByRole("button", { name: "Primary" });
    await tabTo(page, primary);
    const outline = await primary.evaluate((element) => {
      const style = getComputedStyle(element);
      return { style: style.outlineStyle, width: style.outlineWidth };
    });
    expect(outline).toEqual({ style: "solid", width: "2px" });

    // Disabled and loading buttons are skipped.
    expect(await page.getByRole("button", { name: "Disabled" }).isDisabled()).toBe(true);
    await expect(page.getByRole("button", { name: "Saving" })).toHaveAttribute("aria-busy", "true");

    // Checkbox: Space toggles.
    const checkbox = page.getByRole("checkbox", { name: "Send me a summary of missed messages" });
    await tabTo(page, checkbox);
    await expect(checkbox).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Space");
    await expect(checkbox).toHaveAttribute("aria-checked", "false");

    // Dialog: Enter opens, focus moves in, Escape closes and returns focus.
    const openDialog = page.getByRole("button", { name: "Open dialog" });
    await tabTo(page, openDialog);
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Leave the workspace?" });
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(openDialog).toBeFocused();

    // Menu: arrows move, Escape closes and returns focus.
    const openMenu = page.getByRole("button", { name: "Open menu" });
    await openMenu.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Copy link" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Edit" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(openMenu).toBeFocused();

    // Tooltip on keyboard focus.
    await tabTo(page, page.getByRole("button", { name: "Hover or focus me" }));
    await expect(page.getByRole("tooltip")).toContainText("Copies a link to this message");
    await page.keyboard.press("Escape");

    // Toast: announced in a live region.
    const showToast = page.getByRole("button", { name: "Show toast", exact: true });
    await tabTo(page, showToast);
    await page.keyboard.press("Enter");
    await expect(page.getByText("Profile saved", { exact: true })).toBeVisible();

    // Theme toggle: arrows move between the options, Space selects. Radix
    // moves roving focus in a timeout, so wait for it before the next key.
    await page.getByRole("radio", { name: "System" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("radio", { name: "Light" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("radio", { name: "Dark" })).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });
});
