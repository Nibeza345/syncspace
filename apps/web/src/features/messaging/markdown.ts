/**
 * The Markdown subset of a message body (PRD A-07, FR-034), parsed from text
 * to a small tree. This file knows nothing about HTML or React: it reads
 * characters and produces nodes, and `markdown-view.ts` turns the nodes into
 * React elements. No HTML is parsed anywhere, so markup in a message is text.
 *
 * Grammar
 *
 *   body       = block*
 *   block      = code-block | quote | list | paragraph          (blank lines separate)
 *   code-block = "```" rest-of-line NL (any line)* ("```" | end of input)
 *   quote      = (">" " "? inline NL)+
 *   list       = (("-" | "*") " "+ inline NL)+                  unordered
 *              | (digits{1,9} ("." | ")") " "+ inline NL)+      ordered
 *   paragraph  = (inline NL)+                                   NL inside is a line break
 *
 *   inline     = (code | bold | italic | strike | link | autolink | mention | escape | text)*
 *   code       = "`" (not "`" or NL)+ "`"                       content is literal
 *   bold       = "**" inline "**"
 *   italic     = "*" inline "*" | "_" inline "_"                "_" only at word boundaries
 *   strike     = "~~" inline "~~"
 *   link       = "[" inline "](" url ")"                        url: http, https or mailto
 *   autolink   = ("http://" | "https://") non-space+            after a space, "(" or a marker
 *   mention    = "<@" uuid ">"                                  only when the server stored it
 *   escape     = "\" ascii-punctuation
 *
 * Whatever does not complete one of these stays the text it was typed as.
 *
 * Cost: one pass over the input with a stack that holds at most one open
 * frame per construct, plus three look-ahead tables built in one backward
 * pass. Time and nesting depth are linear and constant in the input length.
 */

export type InlineNode =
  | { type: "text"; text: string }
  | { type: "break" }
  | { type: "code"; text: string }
  | { type: "bold"; children: InlineNode[] }
  | { type: "italic"; children: InlineNode[] }
  | { type: "strike"; children: InlineNode[] }
  | { type: "link"; href: string; children: InlineNode[] }
  | { type: "mention"; userId: string };

export type BlockNode =
  | { type: "paragraph"; children: InlineNode[] }
  | { type: "code-block"; text: string }
  | { type: "quote"; children: InlineNode[] }
  | { type: "list"; ordered: boolean; start: number; items: InlineNode[][] };

/** The only schemes that become links. */
const LINK_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"]);
/** Longer than any real link; also bounds what is handed to the URL parser. */
const URL_MAX_LENGTH = 2048;

/**
 * Decides whether typed text may be the `href` of a link, and returns the
 * parsed, normalised URL when it may. Everything else returns `null` and is
 * shown as text.
 *
 * Refused before parsing: any character at or below U+0020 or in
 * U+007F–U+009F (browsers drop tabs and line breaks inside a URL, which is
 * how `java\tscript:` becomes a script URL), zero-width and bidirectional
 * control characters, and anything over 2,048 characters. Refused after
 * parsing: every scheme but `http`, `https` and `mailto`; a web URL without
 * a host; and a web URL with a user name or password
 * (`https://bank.example@evil.example`). Relative URLs do not parse, so they
 * are text too.
 */
export function safeHref(raw: string): string | null {
  if (raw.length === 0 || raw.length > URL_MAX_LENGTH) return null;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return null;
    // Invisible and direction-changing characters have no place in an address.
    if (
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2069) ||
      code === 0x00ad ||
      code === 0xfeff
    ) {
      return null;
    }
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!LINK_PROTOCOLS.has(url.protocol)) return null;
  if (url.protocol === "mailto:") return url.pathname.includes("@") ? url.href : null;
  if (url.hostname === "" || url.username !== "" || url.password !== "") return null;
  // The URL parser is forgiving: `https:example.com`, `https:/example.com` and
  // `https:///example.com` all parse to a host. A link is typed as scheme,
  // two slashes, host.
  if (!/^https?:\/\/[^/\\?#]/i.test(raw)) return null;
  return url.href;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `<@` + 36 characters + `>`. */
const MENTION_LENGTH = 39;

const isSpace = (char: string | undefined) =>
  char === undefined || char === " " || char === "\n" || char === "\t";
const isWordChar = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
const isAsciiPunctuation = (char: string | undefined) =>
  char !== undefined && /[!-/:-@[-`{-~]/.test(char);

/** A bare address starts a line or follows a space, an opening parenthesis or an emphasis marker. */
const canStartAutolink = (previous: string | undefined) =>
  isSpace(previous) || previous === "(" || previous === "*" || previous === "_" || previous === "~";

type FrameType = "bold" | "italic*" | "italic_" | "strike" | "link";

interface Frame {
  type: FrameType;
  /** What the opener was typed as, restored if the frame never closes. */
  marker: string;
  children: InlineNode[];
}

function pushText(target: InlineNode[], text: string): void {
  if (text === "") return;
  const last = target.at(-1);
  if (last?.type === "text") last.text += text;
  else target.push({ type: "text", text });
}

/**
 * Parses one run of inline text (which may contain line breaks).
 * `mentions` are the user IDs the server stored for the message, lowercase.
 */
export function parseInline(source: string, mentions: ReadonlySet<string>): InlineNode[] {
  const length = source.length;
  // Look-ahead tables, built once: where the next "`", ")" and line break are.
  const nextBacktick = new Int32Array(length + 1).fill(-1);
  const nextParen = new Int32Array(length + 1).fill(-1);
  const nextBreak = new Int32Array(length + 1).fill(length);
  for (let index = length - 1; index >= 0; index -= 1) {
    const char = source[index];
    nextBacktick[index] = char === "`" ? index : (nextBacktick[index + 1] ?? -1);
    nextParen[index] = char === ")" ? index : (nextParen[index + 1] ?? -1);
    nextBreak[index] = char === "\n" ? index : (nextBreak[index + 1] ?? length);
  }

  const root: InlineNode[] = [];
  /** At most one frame per type is ever open, so this never holds more than five. */
  const stack: Frame[] = [];
  const open = new Set<FrameType>();
  const target = () => stack.at(-1)?.children ?? root;

  /** Turns the innermost frame back into the text it was typed as. */
  const abandon = () => {
    const frame = stack.pop();
    if (frame === undefined) return;
    open.delete(frame.type);
    const parent = target();
    pushText(parent, frame.marker);
    for (const child of frame.children) {
      if (child.type === "text") pushText(parent, child.text);
      else parent.push(child);
    }
  };

  /** Closes the open frame of this type; frames opened inside it become text. */
  const close = (type: FrameType): Frame | null => {
    if (!open.has(type)) return null;
    while (stack.at(-1)?.type !== type) abandon();
    const frame = stack.pop();
    if (frame === undefined) return null;
    open.delete(type);
    return frame;
  };

  const openFrame = (type: FrameType, marker: string) => {
    stack.push({ type, marker, children: [] });
    open.add(type);
  };

  /** Handles a `**`, `*`, `_` or `~~` run at `index`. Returns how far it moved. */
  const emphasis = (
    type: Exclude<FrameType, "link">,
    marker: string,
    index: number,
    canOpen: boolean,
    canClose: boolean,
  ): number => {
    if (open.has(type) && canClose) {
      const frame = close(type);
      if (frame !== null && frame.children.length > 0) {
        const node: InlineNode =
          type === "bold"
            ? { type: "bold", children: frame.children }
            : type === "strike"
              ? { type: "strike", children: frame.children }
              : { type: "italic", children: frame.children };
        target().push(node);
      } else {
        // Nothing between the markers: both stay text.
        pushText(target(), marker + marker);
      }
    } else if (!open.has(type) && canOpen) {
      openFrame(type, marker);
    } else {
      pushText(target(), marker);
    }
    return index + marker.length;
  };

  let index = 0;
  while (index < length) {
    const char = source[index] as string;
    const next = source[index + 1];
    const previous = index === 0 ? undefined : source[index - 1];

    if (char === "\n") {
      target().push({ type: "break" });
      index += 1;
      continue;
    }

    if (char === "\\" && isAsciiPunctuation(next)) {
      pushText(target(), next as string);
      index += 2;
      continue;
    }

    if (char === "`") {
      const end = nextBacktick[index + 1] ?? -1;
      if (end > index + 1 && end < (nextBreak[index] ?? length)) {
        target().push({ type: "code", text: source.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
      pushText(target(), char);
      index += 1;
      continue;
    }

    if (char === "*" && next === "*") {
      const after = source[index + 2];
      index = emphasis("bold", "**", index, !isSpace(after), !isSpace(previous));
      continue;
    }
    if (char === "~" && next === "~") {
      const after = source[index + 2];
      index = emphasis("strike", "~~", index, !isSpace(after), !isSpace(previous));
      continue;
    }
    if (char === "*") {
      index = emphasis("italic*", "*", index, !isSpace(next), !isSpace(previous));
      continue;
    }
    if (char === "_") {
      // Only at word boundaries, so snake_case_names stay as typed.
      const canOpen = !isSpace(next) && !isWordChar(previous);
      const canClose = !isSpace(previous) && !isWordChar(next);
      index = emphasis("italic_", "_", index, canOpen, canClose);
      continue;
    }

    if (char === "[") {
      // No link inside a link.
      if (open.has("link")) pushText(target(), char);
      else openFrame("link", "[");
      index += 1;
      continue;
    }

    if (char === "]" && open.has("link")) {
      const end = next === "(" ? (nextParen[index + 2] ?? -1) : -1;
      // On the same line and of a sane length, checked before anything is copied.
      const plausible =
        end !== -1 && end < (nextBreak[index] ?? length) && end - index - 2 <= URL_MAX_LENGTH;
      const href = plausible ? safeHref(source.slice(index + 2, end)) : null;
      const frame = close("link");
      if (frame !== null && href !== null && frame.children.length > 0) {
        target().push({ type: "link", href, children: frame.children });
        index = end + 1;
        continue;
      }
      // Not a link this client will make: everything is shown as typed.
      if (frame !== null) {
        const parent = target();
        pushText(parent, "[");
        for (const child of frame.children) {
          if (child.type === "text") pushText(parent, child.text);
          else parent.push(child);
        }
      }
      pushText(target(), "]");
      index += 1;
      continue;
    }

    if (char === "<" && next === "@" && source[index + MENTION_LENGTH - 1] === ">") {
      const id = source.slice(index + 2, index + MENTION_LENGTH - 1);
      if (UUID.test(id) && mentions.has(id.toLowerCase())) {
        target().push({ type: "mention", userId: id.toLowerCase() });
        index += MENTION_LENGTH;
        continue;
      }
    }

    if (
      (char === "h" || char === "H") &&
      !open.has("link") &&
      canStartAutolink(previous) &&
      /^https?:\/\//i.test(source.slice(index, index + 8))
    ) {
      let runEnd = index;
      while (runEnd < length && !/[\s<>"`]/.test(source[runEnd] as string)) runEnd += 1;
      // Punctuation that ends a sentence is not part of the address.
      let end = runEnd;
      while (end > index && /[.,;:!?'")\]*_~]/.test(source[end - 1] as string)) end -= 1;
      const raw = end - index <= URL_MAX_LENGTH ? source.slice(index, end) : "";
      const href = safeHref(raw);
      if (href !== null) {
        target().push({ type: "link", href, children: [{ type: "text", text: raw }] });
        index = end;
        continue;
      }
      // Not an address this client links: the whole run is text, read once.
      pushText(target(), source.slice(index, runEnd));
      index = runEnd;
      continue;
    }

    pushText(target(), char);
    index += 1;
  }
  while (stack.length > 0) abandon();
  return root;
}

const FENCE = /^```/;
const QUOTE = /^> ?/;
const UNORDERED = /^[-*] +(?=\S)/;
const ORDERED = /^(\d{1,9})[.)] +(?=\S)/;

/**
 * Parses a message body. `mentions` is the message's stored mention list;
 * a `<@id>` token whose ID is not in it is text.
 */
export function parseMarkdown(body: string, mentions: readonly string[] = []): BlockNode[] {
  const mentionSet = new Set(mentions.map((id) => id.toLowerCase()));
  const lines = body.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const blocks: BlockNode[] = [];
  const inline = (text: string) => parseInline(text, mentionSet);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] as string;
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    if (FENCE.test(line)) {
      const content: string[] = [];
      index += 1;
      while (index < lines.length && !FENCE.test(lines[index] as string)) {
        content.push(lines[index] as string);
        index += 1;
      }
      // Skip the closing fence; an unclosed block runs to the end.
      index += 1;
      blocks.push({ type: "code-block", text: content.join("\n") });
      continue;
    }
    if (QUOTE.test(line)) {
      const content: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index] as string)) {
        content.push((lines[index] as string).replace(QUOTE, ""));
        index += 1;
      }
      blocks.push({ type: "quote", children: inline(content.join("\n")) });
      continue;
    }
    const ordered = ORDERED.exec(line);
    if (ordered !== null || UNORDERED.test(line)) {
      const marker = ordered !== null ? ORDERED : UNORDERED;
      const items: InlineNode[][] = [];
      while (index < lines.length && marker.test(lines[index] as string)) {
        items.push(inline((lines[index] as string).replace(marker, "")));
        index += 1;
      }
      blocks.push({
        type: "list",
        ordered: ordered !== null,
        start: ordered === null ? 1 : Number(ordered[1]),
        items,
      });
      continue;
    }
    const content: string[] = [];
    while (index < lines.length) {
      const current = lines[index] as string;
      if (
        current.trim() === "" ||
        FENCE.test(current) ||
        QUOTE.test(current) ||
        UNORDERED.test(current) ||
        ORDERED.test(current)
      ) {
        break;
      }
      content.push(current);
      index += 1;
    }
    blocks.push({ type: "paragraph", children: inline(content.join("\n")) });
  }
  return blocks;
}

/** The plain text of a body, for previews and the screen-reader announcement. */
export function plainTextOf(
  blocks: readonly BlockNode[],
  nameOf: (userId: string) => string,
): string {
  const inlineText = (nodes: readonly InlineNode[]): string =>
    nodes
      .map((node) => {
        switch (node.type) {
          case "text":
          case "code":
            return node.text;
          case "break":
            return " ";
          case "mention":
            return `@${nameOf(node.userId)}`;
          default:
            return inlineText(node.children);
        }
      })
      .join("");
  return blocks
    .map((block) => {
      switch (block.type) {
        case "code-block":
          return block.text;
        case "list":
          return block.items.map(inlineText).join(" ");
        default:
          return inlineText(block.children);
      }
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
