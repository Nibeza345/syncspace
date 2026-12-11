import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type BlockNode,
  type InlineNode,
  parseInline,
  parseMarkdown,
  plainTextOf,
  safeHref,
} from "../src/features/messaging/markdown";
import { ELEMENTS, LINK_REL, MessageBody } from "../src/features/messaging/markdown-view";
import { XSS_CORPUS } from "./fixtures/xss-corpus";

/**
 * The Markdown subset renderer: what it makes of ordinary messages, what it
 * refuses to make of hostile ones, and how long it takes.
 */

const ALICE = "0193a5b2-7c1e-7a10-9f6b-0000000000a1";
const BOB = "0193a5b2-7c1e-7a10-9f6b-0000000000b2";
const NAMES: Record<string, string> = { [ALICE]: "Alice Example", [BOB]: "Bob <b>Example</b>" };
const nameOf = (id: string) => NAMES[id] ?? "Former member";

function html(body: string, mentions: readonly string[] = []): string {
  return renderToStaticMarkup(MessageBody({ body, mentions, nameOf, selfId: ALICE }));
}

/** The markup without the wrapper and without class attributes, for reading. */
function inner(body: string, mentions: readonly string[] = []): string {
  return html(body, mentions)
    .replace(/ class="[^"]*"/g, "")
    .replace(/ dir="(auto|ltr)"/g, "")
    .replace(/^<div>|<\/div>$/g, "");
}

const LINK_ATTRIBUTES = `rel="${LINK_REL}" target="_blank"`;

describe("the subset", () => {
  it("plain text is a paragraph", () => {
    expect(inner("hello world")).toBe("<p>hello world</p>");
  });

  it("bold, italic, strikethrough and inline code", () => {
    expect(inner("**bold** *italic* _also_ ~~gone~~ `code`")).toBe(
      "<p><strong>bold</strong> <em>italic</em> <em>also</em> <del>gone</del> <code>code</code></p>",
    );
  });

  it("emphasis nests", () => {
    expect(inner("**bold and *italic* inside**")).toBe(
      "<p><strong>bold and <em>italic</em> inside</strong></p>",
    );
  });

  it("markers that do not pair stay as typed", () => {
    expect(inner("2 * 3 * 4")).toBe("<p>2 * 3 * 4</p>");
    expect(inner("snake_case_name and a_b")).toBe("<p>snake_case_name and a_b</p>");
    expect(inner("**unclosed")).toBe("<p>**unclosed</p>");
    expect(inner("a ~~ b")).toBe("<p>a ~~ b</p>");
    expect(inner("****")).toBe("<p>****</p>");
  });

  it("inline code is literal", () => {
    expect(inner("`**not bold** [x](https://example.com)`")).toBe(
      "<p><code>**not bold** [x](https://example.com)</code></p>",
    );
  });

  it("a backslash escapes punctuation", () => {
    expect(inner("\\*not italic\\* and \\`not code\\`")).toBe("<p>*not italic* and `not code`</p>");
  });

  it("a line break inside a paragraph is a break; a blank line starts a new paragraph", () => {
    expect(inner("one\ntwo\n\nthree")).toBe("<p>one<br/>two</p><p>three</p>");
    expect(inner("one\r\ntwo")).toBe("<p>one<br/>two</p>");
  });

  it("code blocks keep their text exactly", () => {
    expect(inner("```\nconst a = 1 < 2;\n  **x**\n```")).toBe(
      "<pre><code>const a = 1 &lt; 2;\n  **x**</code></pre>",
    );
    expect(inner("```ts\nlet a;\n```\nafter")).toBe("<pre><code>let a;</code></pre><p>after</p>");
    // Unclosed: runs to the end.
    expect(inner("```\nstill code")).toBe("<pre><code>still code</code></pre>");
  });

  it("quotes", () => {
    expect(inner("> quoted **text**\n> second line\nafter")).toBe(
      "<blockquote>quoted <strong>text</strong><br/>second line</blockquote><p>after</p>",
    );
  });

  it("lists, unordered and ordered", () => {
    expect(inner("- one\n- two *2*\n* three")).toBe(
      "<ul><li>one</li><li>two <em>2</em></li><li>three</li></ul>",
    );
    expect(inner("1. one\n2. two")).toBe("<ol><li>one</li><li>two</li></ol>");
    expect(inner("3) three\n4) four")).toBe('<ol start="3"><li>three</li><li>four</li></ol>');
    // A marker without text is text.
    expect(inner("-")).toBe("<p>-</p>");
    expect(inner("1.")).toBe("<p>1.</p>");
  });

  it("links: http, https and mailto, each with rel and target", () => {
    expect(inner("[docs](https://example.com/a?b=1)")).toBe(
      `<p><a href="https://example.com/a?b=1" ${LINK_ATTRIBUTES}>docs</a></p>`,
    );
    expect(inner("[old](http://example.com)")).toBe(
      `<p><a href="http://example.com/" ${LINK_ATTRIBUTES}>old</a></p>`,
    );
    expect(inner("[mail](mailto:a@example.com)")).toBe(
      `<p><a href="mailto:a@example.com" ${LINK_ATTRIBUTES}>mail</a></p>`,
    );
    expect(inner("[**bold** label](https://example.com/)")).toBe(
      `<p><a href="https://example.com/" ${LINK_ATTRIBUTES}><strong>bold</strong> label</a></p>`,
    );
  });

  it("bare web addresses become links, without the sentence's punctuation", () => {
    expect(inner("see https://example.com/a_b, ok")).toBe(
      `<p>see <a href="https://example.com/a_b" ${LINK_ATTRIBUTES}>https://example.com/a_b</a>, ok</p>`,
    );
    expect(inner("(https://example.com/x).")).toBe(
      `<p>(<a href="https://example.com/x" ${LINK_ATTRIBUTES}>https://example.com/x</a>).</p>`,
    );
    // Not at a word boundary: not a link.
    expect(inner("xhttps://example.com")).toBe("<p>xhttps://example.com</p>");
  });

  it("anything that is not such a link is shown as typed", () => {
    expect(inner("[x](javascript:alert(1))")).toBe("<p>[x](javascript:alert(1))</p>");
    expect(inner("[x](/relative)")).toBe("<p>[x](/relative)</p>");
    expect(inner("[x] (https://example.com)")).toContain("[x] (");
    expect(inner("[x]")).toBe("<p>[x]</p>");
  });

  it("mentions render from the stored mention list and the member's name, not from the text", () => {
    expect(inner(`hi <@${ALICE}>`, [ALICE])).toBe("<p>hi <span>@Alice Example</span></p>");
    // Not stored by the server for this message: text.
    expect(inner(`hi <@${ALICE}>`, [])).toBe(`<p>hi &lt;@${ALICE}&gt;</p>`);
    // Upper-case token, lower-case stored ID.
    expect(inner(`<@${ALICE.toUpperCase()}>`, [ALICE])).toBe("<p><span>@Alice Example</span></p>");
    // A stored ID nobody can name any more.
    const gone = "0193a5b2-7c1e-7a10-9f6b-0000000000c3";
    expect(inner(`<@${gone}>`, [gone])).toBe("<p><span>@Former member</span></p>");
    // A display name is text like any other.
    expect(inner(`<@${BOB}>`, [BOB])).toBe("<p><span>@Bob &lt;b&gt;Example&lt;/b&gt;</span></p>");
  });

  it("the signed-in user's own mention is marked differently", () => {
    const own = html(`<@${ALICE}>`, [ALICE]);
    const other = html(`<@${BOB}>`, [BOB]);
    const classOf = (markup: string) => /<span class="([^"]*)"/.exec(markup)?.[1];
    expect(classOf(own)).not.toBe(classOf(other));
  });

  it("HTML is text", () => {
    expect(inner("<b>bold?</b> &amp; <br>")).toBe(
      "<p>&lt;b&gt;bold?&lt;/b&gt; &amp;amp; &lt;br&gt;</p>",
    );
  });

  it("an empty body renders nothing inside the wrapper", () => {
    expect(inner("")).toBe("");
    expect(inner("\n\n  \n")).toBe("");
  });

  it("gives the plain text for announcements", () => {
    const blocks = parseMarkdown(`**Hi** <@${ALICE}>,\nsee [docs](https://example.com)\n- a\n- b`, [
      ALICE,
    ]);
    expect(plainTextOf(blocks, nameOf)).toBe("Hi @Alice Example, see docs a b");
  });
});

describe("safeHref", () => {
  it("accepts only http, https and mailto", () => {
    expect(safeHref("https://example.com/")).toBe("https://example.com/");
    expect(safeHref("http://example.com:8080/a?b#c")).toBe("http://example.com:8080/a?b#c");
    expect(safeHref("mailto:a@example.com")).toBe("mailto:a@example.com");
    for (const refused of [
      "",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "\u0000javascript:alert(1)",
      "data:text/html,x",
      "vbscript:x",
      "file:///etc/passwd",
      "ftp://example.com/",
      "blob:https://example.com/1",
      "//example.com/",
      "/path",
      "#fragment",
      "example.com",
      "https:example.com",
      "https:/example.com",
      "https://",
      "https://user@example.com/",
      "https://user:pw@example.com/",
      "https://example.com/a b",
      `https://example.com/${String.fromCharCode(0x202e)}`,
      `https://exa${String.fromCharCode(0x200b)}mple.com/`,
      "mailto:",
      `https://example.com/${"a".repeat(2100)}`,
    ]) {
      expect(safeHref(refused), JSON.stringify(refused)).toBeNull();
    }
  });
});

// ---- the corpus -----------------------------------------------------------------------------

/** Every tag in a piece of markup. React escapes `<` in text and attributes, so each match is a real tag. */
function tagsOf(markup: string): { name: string; attributes: Record<string, string> }[] {
  const tags: { name: string; attributes: Record<string, string> }[] = [];
  for (const match of markup.matchAll(/<([^>]*)>/g)) {
    const content = match[1] ?? "";
    if (content.startsWith("/")) continue;
    const name = /^[^\s/]+/.exec(content)?.[0] ?? "";
    const attributes: Record<string, string> = {};
    for (const attribute of content.slice(name.length).matchAll(/([^\s=/]+)(?:="([^"]*)")?/g)) {
      attributes[attribute[1] ?? ""] = attribute[2] ?? "";
    }
    tags.push({ name, attributes });
  }
  return tags;
}

const ALLOWED_ATTRIBUTES: Record<string, readonly string[]> = {
  a: ["href", "rel", "target", "class"],
  ol: ["class", "start"],
};
const DEFAULT_ATTRIBUTES = ["class", "dir"];

function linksOf(blocks: readonly BlockNode[]): string[] {
  const found: string[] = [];
  const walk = (nodes: readonly InlineNode[]) => {
    for (const node of nodes) {
      if (node.type === "link") found.push(node.href);
      if ("children" in node) walk(node.children);
    }
  };
  for (const block of blocks) {
    if (block.type === "list") block.items.forEach(walk);
    else if (block.type !== "code-block") walk(block.children);
  }
  return found;
}

/** Decodes the five entities React writes, to compare text with what was typed. */
const decode = (text: string) =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");

describe("XSS corpus", () => {
  it("has at least 60 entries with distinct names and bodies within the message limit", () => {
    expect(XSS_CORPUS.length).toBeGreaterThanOrEqual(60);
    expect(new Set(XSS_CORPUS.map((entry) => entry.name)).size).toBe(XSS_CORPUS.length);
    expect(new Set(XSS_CORPUS.map((entry) => entry.body)).size).toBe(XSS_CORPUS.length);
    for (const entry of XSS_CORPUS) expect(entry.body.length, entry.name).toBeLessThanOrEqual(4000);
  });

  it.each(XSS_CORPUS.map((entry) => [entry.name, entry] as const))("%s", (_name, entry) => {
    const blocks = parseMarkdown(entry.body);
    const markup = html(entry.body);
    const tags = tagsOf(markup);

    // Only the elements the renderer can make, with only their attributes.
    for (const tag of tags) {
      expect(ELEMENTS as readonly string[]).toContain(tag.name);
      const allowed = ALLOWED_ATTRIBUTES[tag.name] ?? DEFAULT_ATTRIBUTES;
      for (const attribute of Object.keys(tag.attributes)) {
        expect(allowed, `<${tag.name} ${attribute}>`).toContain(attribute);
        expect(attribute.toLowerCase().startsWith("on")).toBe(false);
      }
    }

    // Links: exactly the expected ones, each http, https or mailto, each with rel and target.
    const anchors = tags.filter((tag) => tag.name === "a");
    const hrefs = anchors.map((tag) => decode(tag.attributes.href ?? ""));
    expect(hrefs).toEqual(entry.link === "none" ? [] : entry.link);
    expect(linksOf(blocks)).toEqual(hrefs);
    for (const anchor of anchors) {
      expect(anchor.attributes.href).toMatch(/^(https?:\/\/|mailto:)/);
      expect(["http:", "https:", "mailto:"]).toContain(
        new URL(decode(anchor.attributes.href ?? "")).protocol,
      );
      expect(anchor.attributes.rel).toBe(LINK_REL);
      expect(anchor.attributes.target).toBe("_blank");
    }

    // Nothing typed can end a tag or an attribute: no raw angle bracket or
    // quote from the body survives outside our own tags.
    const textOnly = markup.replace(/<[^>]*>/g, "");
    expect(textOnly).not.toMatch(/[<>]/);
  });

  it("an entry with no link keeps every character that was typed", () => {
    // Bodies without Markdown markers come out as exactly the text that went in.
    const plain = XSS_CORPUS.filter(
      (entry) => entry.link === "none" && !/[*_~`[\]\\\n\r]|^[>-]|^\d+[.)]/.test(entry.body),
    );
    expect(plain.length).toBeGreaterThanOrEqual(8);
    for (const entry of plain) {
      const text = decode(html(entry.body).replace(/<[^>]*>/g, ""));
      expect(text, entry.name).toBe(entry.body);
    }
  });
});

// ---- cost -----------------------------------------------------------------------------------

/** Median of several runs, in milliseconds. */
function timeOf(run: () => void): number {
  const samples: number[] = [];
  for (let round = 0; round < 7; round += 1) {
    const start = performance.now();
    run();
    samples.push(performance.now() - start);
  }
  return samples.sort((a, b) => a - b)[3] ?? 0;
}

const PATHOLOGICAL: Record<string, (length: number) => string> = {
  "unclosed emphasis openers": (n) => "*a **b _c ~~d ".repeat(Math.ceil(n / 14)).slice(0, n),
  "alternating emphasis markers": (n) => "*_".repeat(n / 2),
  "asterisks only": (n) => "*".repeat(n),
  "opening brackets": (n) => "[".repeat(n),
  "link openers that never close": (n) => "[a](".repeat(n / 4),
  "link openers with one distant end": (n) => `${"[a](".repeat(n / 4 - 1)}x)`,
  "closing brackets and parentheses": (n) => "](".repeat(n / 2),
  backticks: (n) => "`".repeat(n),
  "backtick pairs across lines": (n) => "`a\n".repeat(Math.ceil(n / 3)).slice(0, n),
  "addresses that do not parse": (n) => "http://[ ".repeat(Math.ceil(n / 9)).slice(0, n),
  "one unbroken address that does not parse": (n) => `http://[${"a".repeat(n - 8)}`,
  "addresses back to back": (n) => "http://[".repeat(n / 8),
  "mention openers": (n) => "<@".repeat(n / 2),
  backslashes: (n) => "\\".repeat(n),
  "list markers": (n) => "- \n".repeat(Math.ceil(n / 3)).slice(0, n),
  "quote markers": (n) => ">".repeat(n),
  "nested quote and list markers on one line": (n) => "> - ".repeat(n / 4),
  "spaces after a list marker": (n) => `- ${" ".repeat(n - 2)}`,
  "digits before a list marker": (n) => "1".repeat(n),
  "fences that never close": (n) => "```\n".repeat(n / 4),
};

describe("cost", () => {
  it.each(Object.keys(PATHOLOGICAL))(
    "4,000 characters of %s render within the time bound",
    (name) => {
      const make = PATHOLOGICAL[name];
      if (make === undefined) throw new Error("no such input");
      const body = make(4000);
      expect(body.length).toBeLessThanOrEqual(4000);
      expect(body.length).toBeGreaterThanOrEqual(3990);
      // Warm up, then measure parsing and rendering together. The best of
      // five runs is the cost of the code; a single run also measures
      // whatever else the machine is doing (the integration suites run
      // beside this one).
      html(body);
      const elapsed = Math.min(...Array.from({ length: 5 }, () => timeOf(() => html(body))));
      // A typical message takes well under a millisecond; 50 ms is two orders
      // of magnitude of room and still far below anything a reader would notice.
      expect(elapsed, `${name}: ${elapsed.toFixed(2)} ms`).toBeLessThan(50);
    },
  );

  it.each(Object.keys(PATHOLOGICAL))("parsing %s grows linearly, not quadratically", (name) => {
    const make = PATHOLOGICAL[name];
    if (make === undefined) throw new Error("no such input");
    // Far beyond the message limit, where a quadratic parser would be unmistakable:
    // 16 times the input may cost about 16 times as long, never 256 times.
    const small = make(8000);
    const large = make(128_000);
    const none = new Set<string>();
    const parse = (text: string) => () => {
      parseMarkdown(text);
      parseInline(text, none);
    };
    parse(large)();
    const smallTime = Math.max(timeOf(parse(small)), 0.25);
    const largeTime = timeOf(parse(large));
    expect(largeTime, `${smallTime.toFixed(2)} ms → ${largeTime.toFixed(2)} ms`).toBeLessThan(
      smallTime * 64,
    );
  });

  it("nesting depth does not grow with the input", () => {
    const depthOf = (nodes: readonly InlineNode[]): number =>
      nodes.reduce(
        (deepest, node) => Math.max(deepest, "children" in node ? 1 + depthOf(node.children) : 0),
        0,
      );
    for (const make of Object.values(PATHOLOGICAL)) {
      expect(depthOf(parseInline(make(4000), new Set()))).toBeLessThanOrEqual(5);
    }
    expect(depthOf(parseInline("[**_~~*x*~~_**](https://example.com/)", new Set()))).toBe(5);
  });
});
