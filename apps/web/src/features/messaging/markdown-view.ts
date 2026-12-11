import { createElement, type ReactNode } from "react";
import { type BlockNode, type InlineNode, parseMarkdown } from "./markdown";

/**
 * Turns the parsed Markdown subset into React elements. Every piece of user
 * text becomes a React text child, which React escapes; no HTML string is
 * built or injected anywhere (the lint rule `no-inner-html` forbids the two
 * ways to do that across `apps/web/src`).
 *
 * The complete set of elements this file can produce is ELEMENTS, and the
 * only attributes are `class`, `dir`, `start`, and on links `href`, `rel`
 * and `target`. The XSS corpus tests assert exactly that.
 */

export const ELEMENTS = [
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
] as const;

/** What every link carries: no opener, no referrer, no ranking credit. */
export const LINK_REL = "noopener noreferrer nofollow";

const CLASS = {
  body: "flex min-w-0 flex-col gap-1 break-words [overflow-wrap:anywhere]",
  paragraph: "whitespace-pre-wrap",
  code: "rounded-sm border border-border bg-sunken px-1 py-px font-mono text-sm",
  codeBlock:
    "overflow-x-auto rounded-md border border-border bg-sunken px-3 py-2 font-mono text-sm whitespace-pre",
  link: "rounded-sm font-medium text-ink underline decoration-border-strong underline-offset-2 hover:decoration-ink",
  quote: "border-l-2 border-border-strong pl-3 whitespace-pre-wrap text-ink-muted",
  unordered: "list-disc pl-5",
  ordered: "list-decimal pl-5",
  mention: "rounded-sm bg-sunken px-1 font-medium text-ink",
  mentionSelf: "rounded-sm bg-hover px-1 font-semibold text-ink",
} as const;

export interface MarkdownContext {
  /** Display name for a mentioned user ID. */
  nameOf: (userId: string) => string;
  /** The signed-in user: their own mentions are marked. */
  selfId?: string;
}

function renderInline(nodes: readonly InlineNode[], context: MarkdownContext): ReactNode[] {
  return nodes.map((node, key) => {
    switch (node.type) {
      case "text":
        return node.text;
      case "break":
        return createElement("br", { key });
      case "code":
        return createElement("code", { key, className: CLASS.code }, node.text);
      case "bold":
        return createElement("strong", { key }, renderInline(node.children, context));
      case "italic":
        return createElement("em", { key }, renderInline(node.children, context));
      case "strike":
        return createElement("del", { key }, renderInline(node.children, context));
      case "link":
        // `href` passed `safeHref`: http, https or mailto, nothing else.
        return createElement(
          "a",
          { key, href: node.href, rel: LINK_REL, target: "_blank", className: CLASS.link },
          renderInline(node.children, context),
        );
      case "mention":
        // The name comes from the member list, never from the message text.
        return createElement(
          "span",
          {
            key,
            className: node.userId === context.selfId ? CLASS.mentionSelf : CLASS.mention,
          },
          `@${context.nameOf(node.userId)}`,
        );
    }
  });
}

function renderBlock(block: BlockNode, key: number, context: MarkdownContext): ReactNode {
  switch (block.type) {
    case "paragraph":
      return createElement(
        "p",
        { key, dir: "auto", className: CLASS.paragraph },
        renderInline(block.children, context),
      );
    case "code-block":
      return createElement(
        "pre",
        { key, dir: "ltr", className: CLASS.codeBlock },
        createElement("code", null, block.text),
      );
    case "quote":
      return createElement(
        "blockquote",
        { key, dir: "auto", className: CLASS.quote },
        renderInline(block.children, context),
      );
    case "list":
      return createElement(
        block.ordered ? "ol" : "ul",
        {
          key,
          className: block.ordered ? CLASS.ordered : CLASS.unordered,
          ...(block.ordered && block.start !== 1 ? { start: block.start } : {}),
        },
        block.items.map((item, index) =>
          createElement("li", { key: index, dir: "auto" }, renderInline(item, context)),
        ),
      );
  }
}

/** The elements for already parsed blocks. */
export function renderMarkdown(blocks: readonly BlockNode[], context: MarkdownContext): ReactNode {
  return createElement(
    "div",
    { className: CLASS.body },
    blocks.map((block, index) => renderBlock(block, index, context)),
  );
}

/**
 * A message body. `mentions` is the message's stored mention list: a
 * `<@id>` in the text is rendered as a mention only when the server stored
 * that ID for this message.
 */
export function MessageBody({
  body,
  mentions,
  nameOf,
  selfId,
}: {
  body: string;
  mentions: readonly string[];
  nameOf: (userId: string) => string;
  selfId?: string;
}): ReactNode {
  return renderMarkdown(parseMarkdown(body, mentions), {
    nameOf,
    ...(selfId === undefined ? {} : { selfId }),
  });
}
