import { expect, type Page, test } from "@playwright/test";
import { XSS_CORPUS, type XssCase } from "../test/fixtures/xss-corpus";
import { createTeam, messages, openConversation, seat } from "./support/messaging";
import { MAIN_URL } from "./support/server";

/**
 * The XSS corpus in a real browser (ROADMAP M3 criterion 14): every hostile
 * body is sent through the API, delivered live and read again from history,
 * and the page is inspected each time. No script ran, no element exists
 * that the renderer does not make, and no request left the page.
 */

/** The elements and attributes the renderer can produce (markdown-view.ts). */
const ELEMENTS = [
  "div",
  "p",
  "br",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "a",
  "blockquote",
  "ul",
  "ol",
  "li",
  "span",
];
const LINK_REL = "noopener noreferrer nofollow";

interface Rendered {
  tags: string[];
  attributes: string[];
  links: { href: string; rel: string | null; target: string | null }[];
  text: string;
}

/** What each message body is made of, oldest first. */
function inspect(page: Page): Promise<Rendered[]> {
  return page.getByTestId("message").evaluateAll((rows) =>
    rows.map((row) => {
      const body = row.querySelector("[data-message-body] > div");
      const elements = body === null ? [] : [body, ...body.querySelectorAll("*")];
      return {
        tags: [...new Set(elements.map((element) => element.tagName.toLowerCase()))],
        attributes: [
          ...new Set(
            elements.flatMap((element) =>
              element.getAttributeNames().map((name) => `${element.tagName.toLowerCase()}.${name}`),
            ),
          ),
        ],
        links: elements
          .filter((element) => element.tagName === "A")
          .map((anchor) => ({
            href: anchor.getAttribute("href") ?? "",
            rel: anchor.getAttribute("rel"),
            target: anchor.getAttribute("target"),
          })),
        text: body?.textContent ?? "",
      };
    }),
  );
}

/** Things that must not exist anywhere in the document. */
function foreignElements(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [
      ...document.querySelectorAll(
        "iframe, frame, object, embed, applet, base, img, video, audio, source, " +
          "link[rel=import], meta[http-equiv], style:not([nonce]), script:not([nonce]):not([src^='/_next/']), " +
          "math, marquee, details, template, noscript, [srcdoc], [onerror], [onload], [onclick], " +
          "[onmouseover], [onfocus], [style*='expression'], [style*='url(']",
      ),
    ].map((element) => element.outerHTML.slice(0, 120)),
  );
}

test("criterion 14: the XSS corpus renders inert in the message list, live and from history", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  expect(XSS_CORPUS.length).toBeGreaterThanOrEqual(60);
  // Eight senders: the corpus fits inside each one's 20 sends per 10 s.
  const team = await createTeam(7, { label: "xss" });
  const senders = [team.owner, ...team.members];
  const reader = await seat(browser, team.members[0]!);
  const { page } = reader;

  // Watch for anything a payload could do.
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const popups: string[] = [];
  reader.context.on("page", (opened) => {
    if (opened !== page) popups.push(opened.url());
  });
  const gatewayOrigin = new URL(process.env.E2E_REALTIME_URL ?? "ws://127.0.0.1").origin;
  const outside: string[] = [];
  page.on("request", (request) => {
    const origin = new URL(request.url()).origin;
    if (origin !== MAIN_URL && origin !== gatewayOrigin) outside.push(request.url());
  });
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).origin !== gatewayOrigin) outside.push(socket.url());
  });
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as { __csp: string[] }).__csp = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });

  await openConversation(page, team, team.channelId);
  const scriptsBefore = await page.evaluate(() => document.scripts.length);

  // Send every entry, in order. A hostile name and topic ride along.
  const hostileName = `<img src=x onerror="window.__xss=1">`;
  const renamed = await team.owner.client.patch("/api/v1/me", { data: { name: hostileName } });
  expect(renamed.status()).toBe(200);
  const retopic = await team.owner.client.patch(`/api/v1/conversations/${team.channelId}`, {
    data: { topic: `<script>window.__xss=1</script> "><svg onload=window.__xss=1>` },
  });
  expect(retopic.status()).toBe(200);

  const stored: XssCase[] = [];
  const refused: { name: string; status: number }[] = [];
  for (const [index, entry] of XSS_CORPUS.entries()) {
    const sender = senders[index % senders.length]!;
    const response = await sender.client.post(`/api/v1/conversations/${team.channelId}/messages`, {
      data: { clientMessageId: crypto.randomUUID(), body: entry.body },
    });
    if (response.status() === 201) {
      stored.push(entry);
    } else {
      // A body the database cannot hold (a NUL character) is refused as
      // invalid input; nothing else may be refused, and never with a 500.
      refused.push({ name: entry.name, status: response.status() });
      expect(entry.body, entry.name).toContain(String.fromCharCode(0));
      expect(response.status(), `${entry.name}: ${await response.text()}`).toBe(400);
    }
  }
  expect(stored.length).toBeGreaterThanOrEqual(XSS_CORPUS.length - 2);
  expect(stored.length).toBeGreaterThanOrEqual(60);
  test.info().annotations.push({
    type: "corpus",
    description: `${stored.length} of ${XSS_CORPUS.length} stored; refused as invalid: ${JSON.stringify(refused)}`,
  });

  async function check(path: string): Promise<void> {
    await expect(messages(page), path).toHaveCount(stored.length, { timeout: 30_000 });
    const rendered = await inspect(page);
    for (const [index, entry] of stored.entries()) {
      const made = rendered[index]!;
      const where = `${path}: ${entry.name}`;
      for (const tag of made.tags) expect(ELEMENTS, `${where}: <${tag}>`).toContain(tag);
      for (const attribute of made.attributes) {
        const [tag, name] = attribute.split(".") as [string, string];
        const allowed =
          tag === "a"
            ? ["href", "rel", "target", "class"]
            : tag === "ol"
              ? ["class", "start"]
              : ["class", "dir"];
        expect(allowed, `${where}: <${tag} ${name}>`).toContain(name);
      }
      expect(
        made.links.map((link) => link.href),
        where,
      ).toEqual(entry.link === "none" ? [] : entry.link);
      for (const link of made.links) {
        expect(["http:", "https:", "mailto:"], where).toContain(new URL(link.href).protocol);
        expect(link.rel, where).toBe(LINK_REL);
        expect(link.target, where).toBe("_blank");
      }
    }
    // The hostile name and topic are text.
    await expect(page.getByTestId("conversation-topic")).toContainText("<script>");
    await expect(page.getByTestId("message-list").getByText(hostileName).first()).toBeVisible();

    // No script ran.
    expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBe(
      undefined,
    );
    expect(dialogs, path).toEqual([]);
    expect(popups, path).toEqual([]);
    // Nothing the browser had to block either: the markup never asked.
    expect(
      await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp),
      path,
    ).toEqual([]);
    // No unexpected element exists.
    expect(await foreignElements(page), path).toEqual([]);
    // No request left the page.
    expect(outside, path).toEqual([]);
    expect(pageErrors, path).toEqual([]);
  }

  // Live: each one arrived as an event while the page was open.
  await check("live");
  expect(await page.evaluate(() => document.scripts.length)).toBe(scriptsBefore);

  // From history: a fresh page, then older pages until all are loaded.
  await page.reload();
  await expect(page.getByTestId("message-list")).toHaveAttribute("aria-busy", "false");
  const list = page.getByTestId("message-list");
  for (let turn = 0; turn < 10 && (await messages(page).count()) < stored.length; turn += 1) {
    const count = await messages(page).count();
    await list.evaluate((element) => element.scrollTo({ top: 0 }));
    await expect.poll(() => messages(page).count(), { timeout: 15_000 }).toBeGreaterThan(count);
  }
  await check("history");

  // Hovering and focusing every link fires nothing.
  for (const link of await list.locator("[data-message-body] a").all()) {
    await link.scrollIntoViewIfNeeded();
    await link.hover();
    await link.focus();
  }
  expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBe(
    undefined,
  );
  expect(outside).toEqual([]);
  expect(dialogs).toEqual([]);
  await reader.context.close();
});
