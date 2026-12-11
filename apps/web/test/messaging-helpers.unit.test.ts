import type { Conversation, User } from "@syncspace/contracts";
import { describe, expect, it } from "vitest";
import {
  mentionQueryAt,
  suggestMentions,
  toDisplay,
  toWire,
} from "../src/features/messaging/mentions.ts";
import {
  conversationTitle,
  formatCount,
  parseLastConversations,
  rememberConversation,
} from "../src/features/messaging/names.ts";
import { afterSendAttempt, SEND_ATTEMPT_LIMIT } from "../src/features/messaging/reducer.ts";

/** The small pure helpers of the messaging client. */

const ADA = "0193a5b2-7c1e-7a10-9f6b-0000000000a1";
const ADA_LONG = "0193a5b2-7c1e-7a10-9f6b-0000000000a2";
const BOB = "0193a5b2-7c1e-7a10-9f6b-0000000000b1";
const WORKSPACE = "0193a5b2-7c1e-7a10-9f6b-00000000aaaa";
const ROOM = "0193a5b2-7c1e-7a10-9f6b-00000000bbbb";

function user(id: string, name: string): User {
  return { id, name, image: null };
}

const people = new Map<string, User>([
  [ADA, user(ADA, "Ada")],
  [ADA_LONG, user(ADA_LONG, "Ada Lovelace")],
  [BOB, user(BOB, "Bob (ops)")],
]);

describe("mentions between the message box and the wire", () => {
  it("turns each inserted name into its token, the longest name first", () => {
    const pairs = [
      ["Ada", ADA],
      ["Ada Lovelace", ADA_LONG],
    ] as const;
    expect(toWire("@Ada Lovelace and @Ada, hello", pairs)).toBe(
      `<@${ADA_LONG}> and <@${ADA}>, hello`,
    );
  });

  it("leaves text that only looks like a mention alone", () => {
    const text = "@Adam and ada@example.com and @Ada2";
    expect(toWire(text, [["Ada", ADA]])).toBe(text);
    expect(toWire("no pairs, @Ada stays", [])).toBe("no pairs, @Ada stays");
  });

  it("treats a name with pattern characters as plain text", () => {
    expect(toWire("ping @Bob (ops) now", [["Bob (ops)", BOB]])).toBe(`ping <@${BOB}> now`);
  });

  it("shows stored mentions by name and converts back to the same body", () => {
    const body = `Hi <@${ADA_LONG}>, ask <@${BOB}>. Not stored: <@${ADA}>`;
    const shown = toDisplay(body, [ADA_LONG, BOB], people);
    expect(shown.text).toBe(`Hi @Ada Lovelace, ask @Bob (ops). Not stored: <@${ADA}>`);
    expect(toWire(shown.text, shown.pairs)).toBe(body);
  });

  it("keeps the token when the person cannot be named or two share a name", () => {
    const twins = new Map(people).set(ADA_LONG, user(ADA_LONG, "Ada"));
    const body = `<@${ADA}> and <@${ADA_LONG}> and <@${BOB}>`;
    expect(toDisplay(body, [ADA, ADA_LONG, BOB], twins).text).toBe(
      `<@${ADA}> and <@${ADA_LONG}> and @Bob (ops)`,
    );
    expect(toDisplay(body, [ADA], new Map()).text).toBe(body);
  });
});

describe("mention autocomplete", () => {
  it("finds the query at the caret: an @ that starts a word", () => {
    expect(mentionQueryAt("hello @ad", 9)).toEqual({ start: 6, query: "ad" });
    expect(mentionQueryAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQueryAt("mail@ad", 7)).toBeNull();
    expect(mentionQueryAt("hello @ad", 5)).toBeNull();
  });

  it("lets a query run over the spaces of a name, but not for ever", () => {
    expect(mentionQueryAt("@Ada Love", 9)).toEqual({ start: 0, query: "Ada Love" });
    expect(mentionQueryAt("@a b c", 6)).toEqual({ start: 0, query: "a b c" });
    expect(mentionQueryAt("@a b c d", 8)).toBeNull();
    expect(mentionQueryAt("@Ada  Love", 10)).toBeNull();
  });

  it("suggests members by the start of the name or of any word in it", () => {
    const members = [...people.values()];
    expect(suggestMentions(members, "ada").map((member) => member.id)).toEqual([ADA, ADA_LONG]);
    expect(suggestMentions(members, "love").map((member) => member.id)).toEqual([ADA_LONG]);
    expect(suggestMentions(members, "ada l").map((member) => member.id)).toEqual([ADA_LONG]);
    expect(suggestMentions(members, "zed")).toEqual([]);
    expect(suggestMentions(members, "", 2)).toHaveLength(2);
  });
});

describe("names and counts", () => {
  it('shows counts above 99 as "99+"', () => {
    expect([0, 1, 99, 100, 150].map(formatCount)).toEqual(["0", "1", "99", "99+", "99+"]);
  });

  it("titles a DM by the other participants and a former member neutrally", () => {
    const base = {
      id: ROOM,
      workspaceId: WORKSPACE,
      visibility: "private",
      name: null,
      topic: null,
      isDefault: false,
      archivedAt: null,
      lastSequence: 0,
    };
    const dm = { ...base, kind: "dm", participantIds: [ADA, BOB] } as unknown as Conversation;
    expect(conversationTitle(dm, ADA, people)).toBe("Bob (ops)");
    const group = {
      ...base,
      kind: "group_dm",
      participantIds: [ADA, BOB, "0193a5b2-7c1e-7a10-9f6b-0000000000ff"],
    } as unknown as Conversation;
    expect(conversationTitle(group, ADA, people)).toBe("Bob (ops), Former member");
    const channel = { ...base, kind: "channel", name: "launch" } as unknown as Conversation;
    expect(conversationTitle(channel, ADA, people)).toBe("launch");
  });
});

describe("the last-conversation cookie", () => {
  it("holds IDs only, newest first, one per workspace, and ignores anything else", () => {
    const other = "0193a5b2-7c1e-7a10-9f6b-00000000cccc";
    let value = rememberConversation(undefined, WORKSPACE, ROOM);
    value = rememberConversation(value, other, ROOM);
    value = rememberConversation(value, WORKSPACE, other);
    expect(parseLastConversations(value)).toEqual([
      [WORKSPACE, other],
      [other, ROOM],
    ]);
    expect(value).toMatch(/^[0-9a-f:.-]+$/);
    expect(parseLastConversations("<script>:x.not-a-uuid:also-not")).toEqual([]);
    expect(parseLastConversations(undefined)).toEqual([]);
  });

  it("keeps at most ten workspaces", () => {
    let value: string | undefined;
    for (let n = 0; n < 14; n += 1) {
      const workspace = `0193a5b2-7c1e-7a10-9f6b-0000000000${String(n).padStart(2, "0")}`;
      value = rememberConversation(value, workspace, ROOM);
    }
    expect(parseLastConversations(value)).toHaveLength(10);
  });
});

describe("send retries", () => {
  it("retries transient failures with a growing wait, honours Retry-After, and gives up at the limit", () => {
    expect(afterSendAttempt(1, "ok")).toEqual({ kind: "done" });
    expect(afterSendAttempt(1, "transient")).toEqual({ kind: "retry", delayMs: 500 });
    expect(afterSendAttempt(3, "transient")).toEqual({ kind: "retry", delayMs: 2000 });
    expect(afterSendAttempt(1, "transient", 3000)).toEqual({ kind: "retry", delayMs: 3000 });
    expect(afterSendAttempt(2, "rate_limited", 7000)).toEqual({ kind: "retry", delayMs: 7000 });
    expect(afterSendAttempt(SEND_ATTEMPT_LIMIT, "transient")).toEqual({ kind: "fail" });
    expect(afterSendAttempt(1, "refused")).toEqual({ kind: "fail" });
  });
});
