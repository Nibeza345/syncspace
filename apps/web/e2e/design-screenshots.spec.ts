import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { type APIRequestContext, expect, test } from "@playwright/test";
import {
  apiClient,
  newPassword,
  signUp,
  uniqueEmail,
  uniqueIp,
  uniqueSlug,
} from "./support/clients";
import { seedMember, seedMessages } from "./support/db";
import { MAIN_URL } from "./support/server";

/**
 * The reference screenshots in docs/design/screenshots/ (showcase, sign-in,
 * account, workspace shell, conversation, channel browser, members,
 * invitations; light and dark). Opt-in, because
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
    const seeded: { id: string; client: APIRequestContext }[] = [];
    for (const [name, role] of people) {
      const client = await apiClient();
      const response = await signUp(client, {
        name,
        email: uniqueEmail("person"),
        password: newPassword(),
      });
      const { user } = (await response.json()) as { user: { id: string } };
      await seedMember(data.organization.id, data.workspace.id, user.id, role);
      seeded.push({ id: user.id, client });
    }
    const [ade, lin] = seeded as [(typeof seeded)[0], (typeof seeded)[0], (typeof seeded)[0]];
    const me = (
      (await (await context.request.get("/api/v1/me")).json()) as {
        data: { user: { id: string } };
      }
    ).data.user.id;
    const workspaceId = data.workspace.id as string;
    const post = async (client: APIRequestContext, path: string, body: unknown) => {
      const response = await client.post(`/api/v1${path}`, {
        headers: { Origin: MAIN_URL },
        data: body,
      });
      expect(response.status(), path).toBeLessThan(300);
      return (await response.json()) as { data: { id: string } };
    };
    const say = (client: APIRequestContext, conversationId: string, body: string) =>
      post(client, `/conversations/${conversationId}/messages`, {
        clientMessageId: randomUUID(),
        body,
      });

    // The empty default channel: the shell as a new workspace shows it.
    await page.goto(`/w/${workspaceId}`);
    await expect(page.getByRole("heading", { level: 1, name: "general" })).toBeVisible();
    await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "online");
    await shot("workspace-shell");

    // Channels with something in them.
    const channel = async (name: string, topic: string, visibility = "public") =>
      (
        await post(context.request, `/workspaces/${workspaceId}/channels`, {
          name,
          topic,
          visibility,
          memberIds: [ade.id, lin.id],
        })
      ).data.id;
    const launch = await channel("launch", "Shipping the spring release on the 14th");
    const review = await channel("design-review", "Thursday critiques and what came of them");
    await channel("research", "Interviews, notes and what we learned");
    await channel("hiring", "Open roles and interview loops", "private");
    const general = (
      (await (
        await context.request.get(`/api/v1/workspaces/${workspaceId}/conversations`)
      ).json()) as { data: { conversation: { id: string; isDefault: boolean } }[] }
    ).data.find((entry) => entry.conversation.isDefault)?.conversation.id;
    if (general === undefined) throw new Error("no default channel");
    await post(context.request, `/conversations/${general}/members`, {
      userIds: [ade.id, lin.id],
    });

    await say(
      ade.client,
      launch,
      "Morning! The release notes draft is in the doc. Two things are still open:",
    );
    await say(ade.client, launch, "- the pricing page copy\n- screenshots for the **new sidebar**");
    await say(
      lin.client,
      launch,
      `I can take the screenshots. <@${me}> could you look at the copy today?`,
    );
    await say(
      context.request,
      launch,
      "Yes. I will have it by 3 pm, see https://example.com/pricing-draft",
    );
    const typo = await say(lin.client, launch, "Thnaks!");
    const patched = await lin.client.patch(
      `/api/v1/conversations/${launch}/messages/${typo.data.id}`,
      { headers: { Origin: MAIN_URL }, data: { body: "Thanks! One note on the build:" } },
    );
    expect(patched.status()).toBe(200);
    await say(
      lin.client,
      launch,
      "```\npnpm build && pnpm test:e2e\n```\nruns clean on `main` since this morning.",
    );
    const slip = await say(ade.client, launch, "wrong channel, sorry");
    const removed = await ade.client.delete(
      `/api/v1/conversations/${launch}/messages/${slip.data.id}`,
      { headers: { Origin: MAIN_URL } },
    );
    expect(removed.status()).toBe(200);
    await say(ade.client, launch, "> screenshots for the new sidebar\n\nLight and dark, please.");

    // Unread elsewhere: a few with a mention, more than 99, and a direct message.
    await say(ade.client, review, "Notes from Thursday are up.");
    await say(lin.client, review, `<@${me}> your flow got the most votes.`);
    await say(ade.client, review, "Next session: onboarding.");
    await seedMessages(general, ade.id, 120, "Standup note");
    const dm = await post(lin.client, `/workspaces/${workspaceId}/dms`, { userIds: [me] });
    await say(lin.client, dm.data.id, "Do you have five minutes after lunch?");

    await page.goto(`/w/${workspaceId}/c/${launch}`);
    await expect(page.getByTestId("message")).toHaveCount(8);
    await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "online");
    await expect(page.getByTestId("unread-badge")).toHaveCount(3);
    await page
      .getByRole("textbox", { name: /^Message / })
      .fill("On it. I will post the copy here when");
    await shot("conversation");

    await page.goto(`/w/${workspaceId}/channels`);
    await expect(
      page.getByRole("list", { name: "Public channels" }).getByRole("listitem"),
    ).toHaveCount(4);
    await shot("channel-browser");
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
