import type { Conversation, User } from "@syncspace/contracts";

/** Shown for an author or participant this tab cannot name (they left the workspace). */
export const UNKNOWN_PERSON = "Former member";

export function nameIn(people: ReadonlyMap<string, User>, userId: string): string {
  return people.get(userId)?.name ?? UNKNOWN_PERSON;
}

/** A conversation's name as the sidebar and the header show it. */
export function conversationTitle(
  conversation: Conversation,
  selfId: string,
  people: ReadonlyMap<string, User>,
): string {
  if (conversation.kind === "channel") return conversation.name ?? "channel";
  const others = (conversation.participantIds ?? []).filter((id) => id !== selfId);
  if (others.length === 0) return "Just you";
  return others.map((id) => nameIn(people, id)).join(", ");
}

/** Counts above 99 are shown as "99+" (the server's count is exact). */
export function formatCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export function conversationPath(workspaceId: string, conversationId: string): string {
  return `/w/${workspaceId}/c/${conversationId}`;
}

/** Remembers the last conversation opened in each workspace: IDs only, never content. */
export const LAST_CONVERSATION_COOKIE = "syncspace-last-conversations";
const REMEMBERED_WORKSPACES = 10;

/** Parses the cookie value: `workspaceId:conversationId` pairs joined by `.`. */
export function parseLastConversations(value: string | undefined): [string, string][] {
  if (value === undefined || value === "") return [];
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const pairs: [string, string][] = [];
  for (const item of value.split(".").slice(0, REMEMBERED_WORKSPACES)) {
    const [workspaceId, conversationId] = item.split(":");
    if (workspaceId !== undefined && conversationId !== undefined) {
      if (uuid.test(workspaceId) && uuid.test(conversationId)) {
        pairs.push([workspaceId, conversationId]);
      }
    }
  }
  return pairs;
}

/** The new cookie value after opening `conversationId` in `workspaceId`. */
export function rememberConversation(
  value: string | undefined,
  workspaceId: string,
  conversationId: string,
): string {
  const rest = parseLastConversations(value).filter(([id]) => id !== workspaceId);
  return [[workspaceId, conversationId], ...rest]
    .slice(0, REMEMBERED_WORKSPACES)
    .map((pair) => pair.join(":"))
    .join(".");
}
