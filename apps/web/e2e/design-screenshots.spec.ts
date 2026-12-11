import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  apiClient,
  newPassword,
  signUp,
  uniqueEmail,
  uniqueIp,
  uniqueSlug,
} from "./support/clients";
import { seedMember } from "./support/db";
import { MAIN_URL } from "./support/server";

/**
 * The reference screenshots in docs/design/screenshots/ (showcase, sign-in,
 * account, workspace shell, members; light and dark). Opt-in, because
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

    // A workspace with a few seeded people (invitations arrive in M2b).
    const organization = await context.request.post("/api/v1/organizations", {
      headers: { Origin: MAIN_URL },
      data: { name: "Northwind", slug: uniqueSlug("northwind"), workspaceName: "Design" },
    });
    expect(organization.status()).toBe(201);
    const { data } = await organization.json();
    const people: [string, "admin" | "member" | "guest"][] = [
      ["Ade Okafor", "admin"],
      ["Lin Park", "member"],
      ["Sam Rivera", "guest"],
    ];
    for (const [name, role] of people) {
      const client = await apiClient();
      const response = await signUp(client, {
        name,
        email: uniqueEmail("person"),
        password: newPassword(),
      });
      const { user } = (await response.json()) as { user: { id: string } };
      await seedMember(data.organization.id, data.workspace.id, user.id, role);
    }
    await page.goto(`/w/${data.workspace.id}`);
    await expect(page.getByRole("heading", { level: 1, name: "Design" })).toBeVisible();
    await shot("workspace-shell");
    await page.goto(`/w/${data.workspace.id}/members`);
    await expect(page.getByRole("list", { name: "Members" }).getByRole("listitem")).toHaveCount(4);
    await shot("members");

    // The invite dialog showing a fresh link (viewport only: the dialog).
    await page.getByRole("button", { name: "Invite people" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Create link" }).click();
    const linkField = page.getByRole("dialog").getByLabel("Invitation link");
    await expect(linkField).toBeVisible();
    const link = await linkField.inputValue();
    await page.screenshot({ path: `${OUT_DIR}invite-dialog-${theme}.png`, animations: "disabled" });

    // The /invite preview, for someone signed in who is not yet a member.
    const visitor = await browser.newContext({
      baseURL: MAIN_URL,
      colorScheme: theme,
      reducedMotion: "reduce",
      viewport: { width: 1280, height: 860 },
      extraHTTPHeaders: { "X-Forwarded-For": uniqueIp() },
    });
    const joined = await visitor.request.post("/api/auth/sign-up/email", {
      headers: { Origin: MAIN_URL },
      data: { name: "Priya Nair", email: uniqueEmail("priya"), password: newPassword() },
    });
    expect(joined.status()).toBe(200);
    const visitorPage = await visitor.newPage();
    await visitorPage.goto(link);
    await expect(visitorPage.getByRole("button", { name: "Join workspace" })).toBeVisible();
    await visitorPage.screenshot({
      path: `${OUT_DIR}invite-preview-${theme}.png`,
      fullPage: true,
      animations: "disabled",
    });
    await visitor.close();
    await context.close();
  });
}
