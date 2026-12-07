import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { newPassword, uniqueEmail, uniqueIp } from "./support/clients";
import { MAIN_URL } from "./support/server";

/**
 * The six reference screenshots in docs/design/screenshots/. Opt-in, because
 * they write into the repository: `pnpm --filter @syncspace/web screenshots`.
 */
const OUT_DIR = fileURLToPath(new URL("../../../docs/design/screenshots/", import.meta.url));

const requested =
  process.env.npm_lifecycle_event === "screenshots" || process.env.SCREENSHOTS === "1";
test.skip(!requested, "run the screenshots script to refresh the design screenshots");

for (const theme of ["light", "dark"] as const) {
  test(`design screenshots (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: MAIN_URL,
      colorScheme: theme,
      reducedMotion: "reduce",
      viewport: { width: 1280, height: 860 },
      extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
    });
    const page = await context.newPage();
    const shot = (name: string) =>
      page.screenshot({
        path: `${OUT_DIR}${name}-${theme}.png`,
        fullPage: true,
        animations: "disabled",
      });

    await page.goto("/showcase");
    await expect(page.getByRole("heading", { name: "Design system" })).toBeVisible();
    await shot("showcase");

    await page.goto("/sign-in");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await shot("sign-in");

    const account = { name: "Mei Tanaka", email: uniqueEmail("mei"), password: newPassword() };
    const created = await context.request.post("/api/auth/sign-up/email", {
      headers: { Origin: MAIN_URL },
      data: account,
    });
    expect(created.status()).toBe(200);
    await page.goto("/settings/account");
    await expect(page.getByRole("list", { name: "Signed-in sessions" })).toBeVisible();
    await shot("account");
    await context.close();
  });
}
