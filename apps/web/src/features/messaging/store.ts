import {
  type ConversationDetail,
  conversationDetailResponseSchema,
  conversationMembersResponseSchema,
  type ConversationSummary,
  conversationsResponseSchema,
  type Message,
  messageResponseSchema,
  messagesResponseSchema,
  readStateResponseSchema,
  type ServerEvent,
  syncResponseSchema,
  TOPICS,
  type User,
  workspaceMembersResponseSchema,
} from "@syncspace/contracts";
import type { ConnectionEvent, ConnectionState, RealtimeConnection } from "../realtime/connection";
import {
  afterSendAttempt,
  type ConversationAction,
  conversationReducer,
  type ConversationState,
  initialConversationState,
  type SendOutcome,
} from "./reducer";
import { type ApiReply, isTransient, type Transport } from "./transport";

/**
 * The messaging store of one workspace in one tab: the part with I/O.
 *
 * It owns the conversation list (sidebar), the one open conversation (a
 * `conversationReducer` state plus what surrounds it), and the people it can
 * name. It turns connection events and HTTP replies into reducer actions and
 * does what the reducer asks for (`reloadWanted`, `syncWanted`).
 *
 * Everything lives in memory only. Message bodies, drafts and tickets are
 * never written to `localStorage`, `sessionStorage`, a URL or the console,
 * and `dispose()` (sign-out, leaving the workspace) drops all of it.
 *
 * The server decides every permission: a refusal from the API is shown to
 * the user, and a `NOT_FOUND` for the open conversation replaces it with the
 * neutral "no longer available" state.
 */

export type RoomStatus =
  | "loading"
  | "ready"
  /** Access was lost, or the conversation does not exist: the data is dropped. */
  | "gone"
  /** The first load failed for another reason; `retryRoom()` tries again. */
  | "error";

export interface RoomSnapshot {
  conversationId: string;
  status: RoomStatus;
  error: string | null;
  detail: ConversationDetail | null;
  messages: ConversationState;
  /** The conversation's members (first pages), for names and mention autocomplete. */
  members: readonly User[];
  loadingOlder: boolean;
  /** The read position when the conversation was opened: where "New messages" goes. */
  openedReadSequence: number | null;
}

export interface ListSnapshot {
  status: "loading" | "ready" | "error";
  error: string | null;
  conversations: readonly ConversationSummary[];
}

export interface MessagingSnapshot {
  selfId: string;
  workspaceId: string;
  connection: ConnectionState;
  list: ListSnapshot;
  room: RoomSnapshot | null;
  people: ReadonlyMap<string, User>;
  /** The workspace itself is no longer available to this user. */
  workspaceGone: boolean;
  /** Something the user should be told once (shown as a toast, then cleared). */
  notice: { id: number; title: string; description: string } | null;
}

export interface Draft {
  text: string;
  /** Display name → user ID, for the mentions inserted by autocomplete. */
  mentions: readonly (readonly [string, string])[];
}

export interface StoreEnvironment {
  transport: Transport;
  connection: RealtimeConnection;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  newId(): string;
  now(): Date;
}

/** §10.2: an event ahead of a gap waits this long for late frames before a sync. */
export const GAP_WAIT_MS = 250;
/** Several changes to the list in a row cause one reload. */
const LIST_REFRESH_DELAY_MS = 400;
const RETRY_BASE_MS = 1000;
const RETRY_CAP_MS = 15_000;
const HISTORY_PAGE = 50;
const MEMBER_PAGE = 100;
/** People loaded up front for names; beyond this, names come from each conversation. */
const PEOPLE_LIMIT = 500;
/** The gateway's subscription limit per connection (the user topic is not counted). */
const TOPIC_LIMIT = 500;

interface Room {
  conversationId: string;
  status: RoomStatus;
  error: string | null;
  detail: ConversationDetail | null;
  messages: ConversationState;
  members: User[];
  loadingOlder: boolean;
  openedReadSequence: number | null;
  loadingLatest: boolean;
  syncing: boolean;
  syncFailures: number;
  syncTimer: unknown;
  /** The highest sequence a mark-read request was sent for. */
  readSent: number;
  /** The view says the newest message is visible in a focused tab. */
  reading: boolean;
}

function describe(reply: ApiReply): string {
  if (reply.error === null) return "Something went wrong. Try again.";
  if (reply.error.code === "RATE_LIMITED") return "Too many requests. Wait a moment and try again.";
  return reply.error.message;
}

export class MessagingStore {
  private readonly env: StoreEnvironment;
  private readonly selfId: string;
  private readonly workspaceId: string;
  private readonly listeners = new Set<() => void>();
  private snapshot: MessagingSnapshot;

  private disposed = false;
  private started = false;
  private unsubscribe: (() => void)[] = [];
  private summaries = new Map<string, ConversationSummary>();
  /** Per conversation: the highest change sequence already counted in the sidebar. */
  private readonly counted = new Map<string, number>();
  private listStatus: ListSnapshot["status"] = "loading";
  private listError: string | null = null;
  private listTimer: unknown = null;
  private listLoading = false;
  private listStale = false;
  private people = new Map<string, User>();
  private room: Room | null = null;
  private readonly drafts = new Map<string, Draft>();
  /** Messages waiting to be sent, per conversation; the first one is in flight. */
  private readonly sendQueues = new Map<string, { clientMessageId: string; body: string }[]>();
  private workspaceGone = false;
  private notice: MessagingSnapshot["notice"] = null;
  private noticeId = 0;

  constructor(env: StoreEnvironment, options: { selfId: string; workspaceId: string }) {
    this.env = env;
    this.selfId = options.selfId;
    this.workspaceId = options.workspaceId;
    this.snapshot = this.build();
  }

  // ---- subscription (useSyncExternalStore) ---------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): MessagingSnapshot => this.snapshot;

  private build(): MessagingSnapshot {
    const room = this.room;
    return {
      selfId: this.selfId,
      workspaceId: this.workspaceId,
      connection: this.env.connection.getState(),
      list: {
        status: this.listStatus,
        error: this.listError,
        conversations: [...this.summaries.values()],
      },
      room:
        room === null
          ? null
          : {
              conversationId: room.conversationId,
              status: room.status,
              error: room.error,
              detail: room.detail,
              messages: room.messages,
              members: room.members,
              loadingOlder: room.loadingOlder,
              openedReadSequence: room.openedReadSequence,
            },
      people: this.people,
      workspaceGone: this.workspaceGone,
      notice: this.notice,
    };
  }

  private changed(): void {
    if (this.disposed) return;
    this.snapshot = this.build();
    for (const listener of [...this.listeners]) listener();
  }

  // ---- lifecycle --------------------------------------------------------------------------

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const { connection } = this.env;
    this.unsubscribe.push(
      connection.subscribe((event) => this.onConnectionEvent(event)),
      connection.onStateChange(() => this.changed()),
    );
    this.updateTopics();
    connection.start();
    void this.loadList();
    void this.loadPeople();
  }

  /** Sign-out or leaving the workspace: close the socket and drop everything held. */
  dispose(): void {
    if (this.disposed) return;
    for (const stop of this.unsubscribe) stop();
    this.unsubscribe = [];
    this.env.connection.stop();
    this.env.clearTimeout(this.listTimer);
    if (this.room !== null) this.env.clearTimeout(this.room.syncTimer);
    this.room = null;
    this.summaries = new Map();
    this.counted.clear();
    this.people = new Map();
    this.drafts.clear();
    this.notice = null;
    this.snapshot = this.build();
    this.disposed = true;
    this.listeners.clear();
  }

  // ---- people -------------------------------------------------------------------------------

  private addPeople(users: readonly User[]): void {
    if (users.length === 0) return;
    const next = new Map(this.people);
    for (const user of users)
      next.set(user.id, { id: user.id, name: user.name, image: user.image });
    this.people = next;
  }

  private async loadPeople(): Promise<void> {
    let cursor: string | null = null;
    for (let loaded = 0; loaded < PEOPLE_LIMIT; loaded += MEMBER_PAGE) {
      const reply = await this.env.transport(
        "GET",
        `/api/v1/workspaces/${this.workspaceId}/members?limit=${MEMBER_PAGE}${
          cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`
        }`,
      );
      if (this.disposed || reply.error !== null) return;
      const page = workspaceMembersResponseSchema.safeParse(reply.body);
      if (!page.success) return;
      this.addPeople(page.data.data.map((member) => member.user));
      this.changed();
      cursor = page.data.page.nextCursor;
      if (cursor === null) return;
    }
  }

  // ---- the conversation list ----------------------------------------------------------------

  private async loadList(): Promise<void> {
    if (this.listLoading) {
      this.listStale = true;
      return;
    }
    this.listLoading = true;
    this.listStale = false;
    const reply = await this.env.transport(
      "GET",
      `/api/v1/workspaces/${this.workspaceId}/conversations`,
    );
    this.listLoading = false;
    if (this.disposed) return;
    const parsed = reply.error === null ? conversationsResponseSchema.safeParse(reply.body) : null;
    if (parsed === null || !parsed.success) {
      if (reply.status === 404) {
        this.workspaceGone = true;
      } else if (this.listStatus !== "ready") {
        this.listStatus = "error";
        this.listError = describe(reply);
      }
      this.changed();
      // A loaded list stays on screen; the next reconnect or event reloads it.
      if (isTransient(reply) && this.listStatus === "ready") this.refreshListSoon();
      return;
    }
    const next = new Map<string, ConversationSummary>();
    for (const summary of parsed.data.data) {
      next.set(summary.conversation.id, summary);
      this.counted.set(
        summary.conversation.id,
        Math.max(this.counted.get(summary.conversation.id) ?? 0, summary.conversation.lastSequence),
      );
    }
    this.summaries = next;
    this.listStatus = "ready";
    this.listError = null;
    this.updateTopics();
    this.changed();
    if (this.listStale) void this.loadList();
  }

  /** Reloads the list (exact counts) shortly, once, however many reasons arrive. */
  private refreshListSoon(): void {
    if (this.disposed || this.listTimer !== null) return;
    this.listTimer = this.env.setTimeout(() => {
      this.listTimer = null;
      void this.loadList();
    }, LIST_REFRESH_DELAY_MS);
  }

  retryList(): void {
    this.listStatus = "loading";
    this.listError = null;
    this.changed();
    void this.loadList();
  }

  private setSummary(summary: ConversationSummary): void {
    const next = new Map(this.summaries);
    next.set(summary.conversation.id, summary);
    this.summaries = next;
  }

  private removeSummary(conversationId: string): void {
    if (!this.summaries.has(conversationId)) return;
    const next = new Map(this.summaries);
    next.delete(conversationId);
    this.summaries = next;
    this.counted.delete(conversationId);
    this.drafts.delete(conversationId);
  }

  /** Called after this tab created or joined a conversation, before the event arrives. */
  noteJoined(summary: ConversationSummary): void {
    this.setSummary(summary);
    this.updateTopics();
    this.changed();
  }

  /** Called after this tab left or deleted a conversation. */
  noteLeft(conversationId: string): void {
    this.removeSummary(conversationId);
    this.updateTopics();
    this.changed();
  }

  private updateTopics(): void {
    const topics = [TOPICS.workspace(this.workspaceId)];
    const room = this.room;
    // The open conversation first, so it is never the one left out at the limit.
    if (
      room !== null &&
      room.status !== "gone" &&
      (this.summaries.has(room.conversationId) ||
        room.detail?.permissions.includes("realtime.subscribe.conversation") === true)
    ) {
      topics.push(TOPICS.conversation(room.conversationId));
    }
    for (const id of this.summaries.keys()) {
      if (topics.length >= TOPIC_LIMIT) break;
      const topic = TOPICS.conversation(id);
      if (!topics.includes(topic)) topics.push(topic);
    }
    this.env.connection.setWantedTopics(topics);
  }

  // ---- connection events ----------------------------------------------------------------------

  private onConnectionEvent(event: ConnectionEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case "connected":
        if (event.reconnect) {
          // §10: after a reconnect, the heads list and a sync of what is open.
          void this.loadList();
          this.dispatch({ type: "sync.requested" });
          this.retrySyncNow();
        }
        return;
      case "subscribed": {
        const conversationId = conversationIdOf(event.topic);
        if (conversationId === null || event.lastSequence === undefined) return;
        this.headSeen(conversationId, event.lastSequence);
        return;
      }
      case "refused": {
        const conversationId = conversationIdOf(event.topic);
        if (conversationId !== null) this.accessLost(conversationId);
        else if (event.topic === TOPICS.workspace(this.workspaceId)) this.loseWorkspace();
        return;
      }
      case "event":
        this.onServerEvent(event.event);
    }
  }

  /** A conversation's head, from a subscribe acknowledgement or a `conversation.head`. */
  private headSeen(conversationId: string, lastSequence: number): void {
    if (this.room?.conversationId === conversationId) {
      this.dispatch({ type: "head", lastSequence });
    }
    // Changes this tab never saw as events: the sidebar counts need the server's.
    if (lastSequence > (this.counted.get(conversationId) ?? 0)) {
      if (this.summaries.has(conversationId)) this.refreshListSoon();
    }
  }

  private loseWorkspace(): void {
    this.workspaceGone = true;
    this.dropRoom();
    this.summaries = new Map();
    this.changed();
  }

  /** Access to a conversation ended: out of the list, and the open view goes neutral. */
  private accessLost(conversationId: string): void {
    // Nothing more is sent there: what waited in line is dropped with the rest.
    this.sendQueues.get(conversationId)?.splice(1);
    this.removeSummary(conversationId);
    if (this.room?.conversationId === conversationId) this.markGone(this.room);
    this.updateTopics();
    this.changed();
  }

  private markGone(room: Room): void {
    this.env.clearTimeout(room.syncTimer);
    // The data is dropped, not hidden.
    room.status = "gone";
    room.error = null;
    room.detail = null;
    room.members = [];
    room.messages = initialConversationState(this.selfId);
    room.loadingOlder = false;
    this.drafts.delete(room.conversationId);
  }

  private onServerEvent(event: ServerEvent): void {
    switch (event.t) {
      case "message.created":
      case "message.updated":
      case "message.deleted": {
        const { message } = event.d;
        const seq = event.seq ?? message.updatedSequence;
        this.countInSidebar(event.t, seq, message);
        if (this.room?.conversationId === message.conversationId) {
          this.dispatch({ type: "event", seq, message });
        } else {
          this.changed();
        }
        return;
      }
      case "conversation.head":
        this.headSeen(event.d.conversationId, event.d.lastSequence);
        return;
      case "conversation.updated":
      case "channel.updated": {
        const { conversation } = event.d;
        const summary = this.summaries.get(conversation.id);
        if (summary !== undefined) this.setSummary({ ...summary, conversation });
        const room = this.room;
        if (room?.conversationId === conversation.id && room.detail !== null) {
          const wasArchived = room.detail.conversation.archivedAt !== null;
          room.detail = { ...room.detail, conversation };
          // Archiving changes what the caller may do: ask the server again.
          if (wasArchived !== (conversation.archivedAt !== null)) void this.loadDetail(room);
        }
        this.changed();
        return;
      }
      case "conversation.member_added": {
        this.addPeople([event.d.user]);
        const room = this.room;
        if (room?.conversationId === event.d.conversationId && room.detail !== null) {
          if (!room.members.some((member) => member.id === event.d.user.id)) {
            room.members = [...room.members, event.d.user];
            room.detail = { ...room.detail, memberCount: room.detail.memberCount + 1 };
          }
        }
        this.changed();
        return;
      }
      case "conversation.member_removed": {
        const room = this.room;
        if (room?.conversationId === event.d.conversationId && room.detail !== null) {
          if (room.members.some((member) => member.id === event.d.userId)) {
            room.members = room.members.filter((member) => member.id !== event.d.userId);
            room.detail = {
              ...room.detail,
              memberCount: Math.max(0, room.detail.memberCount - 1),
            };
          } else {
            void this.loadDetail(room);
          }
        }
        this.changed();
        return;
      }
      case "conversation.deleted":
      case "channel.removed":
        this.accessLost(event.d.conversationId);
        return;
      case "conversation.left":
        this.accessLost(event.d.conversationId);
        return;
      case "conversation.joined": {
        const { summary } = event.d;
        if (summary.conversation.workspaceId !== this.workspaceId) return;
        this.setSummary(summary);
        this.counted.set(summary.conversation.id, summary.conversation.lastSequence);
        this.updateTopics();
        const room = this.room;
        // Opened as a preview, or shown as gone, and now a member: load it properly.
        if (room?.conversationId === summary.conversation.id) void this.loadDetail(room);
        this.changed();
        return;
      }
      case "read.updated": {
        const summary = this.summaries.get(event.d.conversationId);
        if (summary === undefined) return;
        // Read positions never move backwards (API.md §4.6).
        if (event.d.lastReadSequence < summary.lastReadSequence) return;
        this.setSummary({
          ...summary,
          lastReadSequence: event.d.lastReadSequence,
          unreadCount: event.d.unreadCount,
          mentionCount: event.d.mentionCount,
        });
        this.changed();
        return;
      }
      case "subscription.revoked": {
        const conversationId = conversationIdOf(event.d.topic);
        if (conversationId !== null) this.accessLost(conversationId);
        else if (event.d.topic === TOPICS.workspace(this.workspaceId)) this.loseWorkspace();
        return;
      }
      case "workspace.access_revoked":
        if (event.d.workspaceId === this.workspaceId) this.loseWorkspace();
        return;
      case "member.joined":
        this.addPeople([event.d.member.user]);
        this.changed();
        return;
      default:
        // Events this screen has no use for (workspace settings, roles, M5 events).
        return;
    }
  }

  /** Keeps the sidebar's unread and mention counts in step with message events. */
  private countInSidebar(type: ServerEvent["t"], seq: number, message: Message): void {
    const conversationId = message.conversationId;
    const summary = this.summaries.get(conversationId);
    if (summary === undefined) return;
    const counted = this.counted.get(conversationId) ?? 0;
    // §14: a republished event must not be counted twice.
    if (seq <= counted) return;
    this.counted.set(conversationId, seq);
    // A gap, an edit or a deletion can change the counts in ways only the server knows.
    if (seq > counted + 1 || type !== "message.created") this.refreshListSoon();
    const conversation = {
      ...summary.conversation,
      lastSequence: Math.max(summary.conversation.lastSequence, seq),
      ...(type === "message.created"
        ? {
            lastMessageSequence: Math.max(
              summary.conversation.lastMessageSequence,
              message.sequence,
            ),
            lastMessageAt: message.createdAt,
          }
        : {}),
    };
    if (type !== "message.created" || message.authorId === this.selfId) {
      this.setSummary({ ...summary, conversation });
      return;
    }
    const room = this.room;
    if (room?.conversationId === conversationId && room.reading) {
      // The reader is looking at it: it is read, not unread.
      this.setSummary({ ...summary, conversation });
      this.markRead(message.sequence);
      return;
    }
    this.setSummary({
      ...summary,
      conversation,
      unreadCount: summary.unreadCount + 1,
      mentionCount: summary.mentionCount + (message.mentions.includes(this.selfId) ? 1 : 0),
    });
  }

  // ---- the open conversation ------------------------------------------------------------------

  /** Opens a conversation, replacing the one that was open (its messages are dropped). */
  openRoom(conversationId: string): void {
    if (this.disposed || this.room?.conversationId === conversationId) return;
    this.dropRoom();
    const room: Room = {
      conversationId,
      status: "loading",
      error: null,
      detail: null,
      messages: initialConversationState(this.selfId),
      members: [],
      loadingOlder: false,
      openedReadSequence: null,
      loadingLatest: false,
      syncing: false,
      syncFailures: 0,
      syncTimer: null,
      readSent: 0,
      reading: false,
    };
    this.room = room;
    this.updateTopics();
    this.changed();
    void this.loadDetail(room);
    void this.loadMembers(room);
    this.pump();
  }

  closeRoom(conversationId: string): void {
    if (this.room?.conversationId !== conversationId) return;
    this.dropRoom();
    this.updateTopics();
    this.changed();
  }

  private dropRoom(): void {
    if (this.room !== null) this.env.clearTimeout(this.room.syncTimer);
    this.room = null;
  }

  retryRoom(): void {
    const room = this.room;
    if (room === null || room.status !== "error") return;
    room.status = "loading";
    room.error = null;
    room.messages = initialConversationState(this.selfId);
    this.changed();
    void this.loadDetail(room);
    void this.loadMembers(room);
    this.pump();
  }

  private isOpen(room: Room): boolean {
    return !this.disposed && this.room === room && room.status !== "gone";
  }

  private settleStatus(room: Room): void {
    if (room.status === "loading" && room.detail !== null && room.messages.loaded) {
      room.status = "ready";
    }
  }

  private failRoom(room: Room, reply: ApiReply): void {
    if (reply.status === 404 || reply.status === 403) {
      this.accessLost(room.conversationId);
      return;
    }
    if (room.status === "loading") {
      room.status = "error";
      room.error = describe(reply);
    }
    this.changed();
  }

  private async loadDetail(room: Room): Promise<void> {
    const reply = await this.env.transport("GET", `/api/v1/conversations/${room.conversationId}`);
    if (!this.isOpen(room) && !(this.room === room && room.status === "gone")) return;
    const parsed =
      reply.error === null ? conversationDetailResponseSchema.safeParse(reply.body) : null;
    if (parsed === null || !parsed.success) {
      if (room.status !== "gone") this.failRoom(room, reply);
      return;
    }
    const detail = parsed.data.data;
    if (detail.conversation.workspaceId !== this.workspaceId) {
      // Another workspace's conversation is not shown under this one.
      this.accessLost(room.conversationId);
      return;
    }
    if (room.status === "gone") {
      // Access came back (re-added while the neutral state was showing).
      room.status = "loading";
      room.messages = initialConversationState(this.selfId);
      void this.loadMembers(room);
    }
    room.detail = detail;
    if (room.openedReadSequence === null) room.openedReadSequence = detail.lastReadSequence;
    room.readSent = Math.max(room.readSent, detail.lastReadSequence ?? 0);
    this.settleStatus(room);
    this.updateTopics();
    this.changed();
    this.pump();
  }

  private async loadMembers(room: Room): Promise<void> {
    const members: User[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page += 1) {
      const reply = await this.env.transport(
        "GET",
        `/api/v1/conversations/${room.conversationId}/members?limit=${MEMBER_PAGE}${
          cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`
        }`,
      );
      if (!this.isOpen(room)) return;
      const parsed =
        reply.error === null ? conversationMembersResponseSchema.safeParse(reply.body) : null;
      if (parsed === null || !parsed.success) break;
      members.push(...parsed.data.data.map((member) => member.user));
      cursor = parsed.data.page.nextCursor;
      if (cursor === null) break;
    }
    room.members = members;
    this.addPeople(members);
    this.changed();
  }

  /** Reloads the open conversation's members (after adding or removing someone here). */
  refreshMembers(): void {
    const room = this.room;
    if (room === null || room.status === "gone") return;
    void this.loadMembers(room);
    void this.loadDetail(room);
  }

  private dispatch(action: ConversationAction): void {
    const room = this.room;
    if (room === null || room.status === "gone") return;
    const next = conversationReducer(room.messages, action);
    if (next === room.messages) return;
    room.messages = next;
    this.settleStatus(room);
    this.changed();
    this.pump();
  }

  /** Does what the reducer asks for: the latest page, or a sync from the applied sequence. */
  private pump(): void {
    const room = this.room;
    if (room === null || room.status === "gone" || this.disposed) return;
    if (room.messages.reloadWanted) {
      if (!room.loadingLatest) void this.loadLatest(room);
      return;
    }
    if (room.messages.loaded && room.messages.syncWanted && !room.syncing) {
      room.syncing = true;
      // §10.2: frames that are merely late may still close the gap.
      const wait = room.messages.buffered.size > 0 ? GAP_WAIT_MS : 0;
      room.syncTimer = this.env.setTimeout(() => void this.sync(room), wait);
    }
  }

  private async loadLatest(room: Room): Promise<void> {
    room.loadingLatest = true;
    const reply = await this.env.transport(
      "GET",
      `/api/v1/conversations/${room.conversationId}/messages?limit=${HISTORY_PAGE}`,
    );
    room.loadingLatest = false;
    if (!this.isOpen(room)) return;
    const parsed = reply.error === null ? messagesResponseSchema.safeParse(reply.body) : null;
    if (parsed === null || !parsed.success) {
      if (room.status === "ready" && isTransient(reply)) {
        // After a reset: keep trying while the view shows what it can.
        room.syncTimer = this.env.setTimeout(() => this.pump(), this.retryDelay(room, reply));
        return;
      }
      this.failRoom(room, reply);
      return;
    }
    room.syncFailures = 0;
    this.dispatch({
      type: "history.latest",
      messages: parsed.data.data,
      lastSequence: parsed.data.lastSequence,
      hasMore: parsed.data.page.hasMore,
    });
  }

  private retryDelay(room: Room, reply: ApiReply): number {
    room.syncFailures += 1;
    const backoff = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (room.syncFailures - 1));
    return Math.max(backoff, reply.retryAfterMs ?? 0);
  }

  private async sync(room: Room): Promise<void> {
    room.syncTimer = null;
    if (!this.isOpen(room)) return;
    const after = room.messages.appliedSeq;
    const reply = await this.env.transport(
      "GET",
      `/api/v1/conversations/${room.conversationId}/sync?after=${after}`,
    );
    if (!this.isOpen(room)) return;
    if (reply.error?.code === "SYNC_RESET_REQUIRED") {
      // More than 2,000 changes behind: start again from the latest page.
      room.syncing = false;
      room.syncFailures = 0;
      this.dispatch({ type: "sync.reset" });
      this.pump();
      return;
    }
    const parsed = reply.error === null ? syncResponseSchema.safeParse(reply.body) : null;
    if (parsed === null || !parsed.success) {
      if (reply.status === 404 || reply.status === 403) {
        room.syncing = false;
        this.accessLost(room.conversationId);
        return;
      }
      // Stay "syncing" so nothing starts a second one; try again later.
      room.syncTimer = this.env.setTimeout(
        () => void this.sync(room),
        this.retryDelay(room, reply),
      );
      return;
    }
    room.syncing = false;
    room.syncFailures = 0;
    const before = room.messages;
    this.dispatch({
      type: "sync.result",
      after,
      messages: parsed.data.data,
      lastSequence: parsed.data.lastSequence,
      hasMore: parsed.data.hasMore,
    });
    // `dispatch` pumps only when the state changed; a sync may be wanted still.
    if (room.messages === before) this.pump();
  }

  /** The network is back: do not wait out a sync retry delay. */
  private retrySyncNow(): void {
    const room = this.room;
    if (room === null || room.syncTimer === null || !room.syncing) return;
    this.env.clearTimeout(room.syncTimer);
    room.syncFailures = 0;
    void this.sync(room);
  }

  /** Close `4011` or `4005`: the user asked this tab to connect again. */
  reconnect(): void {
    this.env.connection.reconnectNow();
  }

  /** The tab came back into focus (§10.3). */
  focusReturned(): void {
    this.dispatch({ type: "sync.requested" });
    this.retrySyncNow();
  }

  async loadOlder(): Promise<void> {
    const room = this.room;
    if (room === null || room.status !== "ready" || room.loadingOlder) return;
    if (!room.messages.hasOlder) return;
    const oldestId = room.messages.order[0];
    const oldest = oldestId === undefined ? undefined : room.messages.byId.get(oldestId);
    if (oldest === undefined) return;
    room.loadingOlder = true;
    // An older page is for the window it was asked from: dropped if that was replaced.
    const window = room.messages;
    this.changed();
    const reply = await this.env.transport(
      "GET",
      `/api/v1/conversations/${room.conversationId}/messages?before=${oldest.sequence}&limit=${HISTORY_PAGE}`,
    );
    if (!this.isOpen(room)) return;
    room.loadingOlder = false;
    const parsed = reply.error === null ? messagesResponseSchema.safeParse(reply.body) : null;
    if (parsed === null || !parsed.success) {
      if (reply.status === 404 || reply.status === 403) this.accessLost(room.conversationId);
      else this.tell("Could not load older messages", describe(reply));
      this.changed();
      return;
    }
    const replaced = !room.messages.loaded || room.messages.order[0] !== window.order[0];
    if (!replaced) {
      this.dispatch({
        type: "history.older",
        messages: parsed.data.data,
        hasMore: parsed.data.page.hasMore,
      });
    }
    this.changed();
  }

  // ---- sending --------------------------------------------------------------------------------

  /** Shows the message at once and sends it; retries keep the same `clientMessageId`. */
  send(body: string): void {
    const room = this.room;
    if (room === null || room.status !== "ready") return;
    const clientMessageId = this.env.newId();
    this.dispatch({
      type: "send.started",
      clientMessageId,
      body,
      createdAt: this.env.now().toISOString(),
    });
    this.enqueueSend(room.conversationId, clientMessageId, body);
  }

  retrySend(clientMessageId: string): void {
    const room = this.room;
    const entry = room?.messages.pending.find((item) => item.clientMessageId === clientMessageId);
    if (room === null || entry === undefined || entry.status !== "failed") return;
    this.dispatch({ type: "send.retried", clientMessageId });
    this.enqueueSend(room.conversationId, clientMessageId, entry.body);
  }

  discardSend(clientMessageId: string): void {
    this.dispatch({ type: "send.discarded", clientMessageId });
  }

  /**
   * One request at a time per conversation, in the order the messages were
   * written: two requests in flight together could be stored in either
   * order. A message that is being retried holds back the ones after it.
   */
  private enqueueSend(conversationId: string, clientMessageId: string, body: string): void {
    const queue = this.sendQueues.get(conversationId);
    if (queue !== undefined) {
      queue.push({ clientMessageId, body });
      return;
    }
    this.sendQueues.set(conversationId, [{ clientMessageId, body }]);
    void this.drainSends(conversationId);
  }

  private async drainSends(conversationId: string): Promise<void> {
    const queue = this.sendQueues.get(conversationId);
    for (let head = queue?.[0]; head !== undefined && !this.disposed; head = queue?.[0]) {
      await this.deliver(conversationId, head.clientMessageId, head.body);
      queue?.shift();
    }
    this.sendQueues.delete(conversationId);
  }

  /** Sends one message, retrying as `afterSendAttempt` says, until it is stored or given up. */
  private async deliver(
    conversationId: string,
    clientMessageId: string,
    body: string,
  ): Promise<void> {
    for (let attempt = 1; !this.disposed; attempt += 1) {
      const delayMs = await this.attemptSend(conversationId, clientMessageId, body, attempt);
      if (delayMs === null) return;
      await new Promise<void>((resolve) => this.env.setTimeout(resolve, delayMs));
    }
  }

  /** One request. Returns the wait before the next attempt, or `null` when there is none. */
  private async attemptSend(
    conversationId: string,
    clientMessageId: string,
    body: string,
    attempt: number,
  ): Promise<number | null> {
    const reply = await this.env.transport(
      "POST",
      `/api/v1/conversations/${conversationId}/messages`,
      { clientMessageId, body },
    );
    if (this.disposed) return null;
    const parsed = reply.error === null ? messageResponseSchema.safeParse(reply.body) : null;
    const outcome: SendOutcome =
      parsed?.success === true
        ? "ok"
        : isTransient(reply)
          ? "transient"
          : reply.status === 429
            ? "rate_limited"
            : "refused";
    const next = afterSendAttempt(attempt, outcome, reply.retryAfterMs);
    const here = this.room?.conversationId === conversationId;
    if (next.kind === "done" && parsed?.success === true) {
      if (here) this.dispatch({ type: "send.succeeded", message: parsed.data.data });
      return null;
    }
    // The same ID again: if the first request did arrive, the server answers 200 with it.
    if (next.kind === "retry") return next.delayMs;
    if (here) {
      if (reply.status === 404) {
        this.accessLost(conversationId);
        return null;
      }
      this.dispatch({ type: "send.failed", clientMessageId, error: describe(reply) });
      return null;
    }
    // The conversation is no longer open: the words go back into its draft.
    const draft = this.drafts.get(conversationId);
    if (this.summaries.has(conversationId)) {
      this.drafts.set(conversationId, {
        text: draft === undefined || draft.text === "" ? body : `${body}\n${draft.text}`,
        mentions: draft?.mentions ?? [],
      });
      this.tell(
        "A message was not sent",
        "It is back in that conversation's message box. Open it to try again.",
      );
    }
    return null;
  }

  // ---- editing, deleting, reading ---------------------------------------------------------------

  /** Returns `null` on success, or the sentence to show. */
  async editMessage(messageId: string, body: string): Promise<string | null> {
    const room = this.room;
    if (room === null) return "This conversation is not open.";
    const reply = await this.env.transport(
      "PATCH",
      `/api/v1/conversations/${room.conversationId}/messages/${messageId}`,
      { body },
    );
    return this.applyChange(room, reply);
  }

  async deleteMessage(messageId: string): Promise<string | null> {
    const room = this.room;
    if (room === null) return "This conversation is not open.";
    const reply = await this.env.transport(
      "DELETE",
      `/api/v1/conversations/${room.conversationId}/messages/${messageId}`,
    );
    return this.applyChange(room, reply);
  }

  private applyChange(room: Room, reply: ApiReply): string | null {
    if (!this.isOpen(room)) return null;
    const parsed = reply.error === null ? messageResponseSchema.safeParse(reply.body) : null;
    if (parsed === null || !parsed.success) {
      if (reply.status === 404 && reply.error?.code === "NOT_FOUND") {
        // The message or the conversation is gone: find out which.
        void this.loadDetail(room);
        this.dispatch({ type: "sync.requested" });
      }
      return describe(reply);
    }
    // The response is the same change the event will carry.
    const message = parsed.data.data;
    this.dispatch({ type: "event", seq: message.updatedSequence, message });
    return null;
  }

  /** The view reports whether the newest message is on screen in a focused tab. */
  setReading(reading: boolean): void {
    const room = this.room;
    if (room === null) return;
    room.reading = reading;
  }

  /** Marks the open conversation read up to `sequence` (a message's `sequence`). */
  markRead(sequence: number): void {
    const room = this.room;
    if (room === null || room.status !== "ready" || room.detail?.isMember !== true) return;
    if (sequence <= room.readSent) return;
    room.readSent = sequence;
    const conversationId = room.conversationId;
    void this.env
      .transport("POST", `/api/v1/conversations/${conversationId}/read`, { sequence })
      .then((reply) => {
        if (this.disposed) return;
        const parsed = reply.error === null ? readStateResponseSchema.safeParse(reply.body) : null;
        if (parsed === null || !parsed.success) {
          // Let the next visible message try again.
          if (this.room === room) room.readSent = Math.min(room.readSent, sequence - 1);
          return;
        }
        const summary = this.summaries.get(conversationId);
        if (summary === undefined) return;
        if (parsed.data.data.lastReadSequence < summary.lastReadSequence) return;
        this.setSummary({ ...summary, ...parsed.data.data });
        this.changed();
      });
  }

  // ---- drafts and notices ---------------------------------------------------------------------

  /** Drafts live in this object only: gone on reload, on sign-out and when access ends. */
  getDraft(conversationId: string): Draft {
    return this.drafts.get(conversationId) ?? { text: "", mentions: [] };
  }

  setDraft(conversationId: string, draft: Draft): void {
    if (this.disposed) return;
    if (draft.text === "") this.drafts.delete(conversationId);
    else this.drafts.set(conversationId, draft);
  }

  private tell(title: string, description: string): void {
    this.noticeId += 1;
    this.notice = { id: this.noticeId, title, description };
    this.changed();
  }

  clearNotice(id: number): void {
    if (this.notice?.id !== id) return;
    this.notice = null;
    this.changed();
  }
}

const CONVERSATION_PREFIX = "conversation:";

function conversationIdOf(topic: string): string | null {
  return topic.startsWith(CONVERSATION_PREFIX) ? topic.slice(CONVERSATION_PREFIX.length) : null;
}
