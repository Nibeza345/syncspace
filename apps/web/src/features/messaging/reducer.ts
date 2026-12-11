import type { Message } from "@syncspace/contracts";

/**
 * The message store of one conversation: a pure reducer, no I/O
 * (REALTIME_PROTOCOL.md §10.2, §10.3, §14; ADR 0009).
 *
 * Two sequences matter. A message's `sequence` is its place in the
 * conversation and never changes; the list is ordered by it. Every change
 * (create, edit, delete) takes the conversation's next change sequence,
 * which the message carries as `updatedSequence` and its event as `seq`.
 * `appliedSeq` is the highest change sequence up to which this state is
 * known to be complete.
 *
 * The reducer never fetches. It says what it needs through `syncWanted` and
 * `reloadWanted`, and the store (the part with I/O) acts on them.
 */

export type PendingStatus =
  /** The request is on its way, or waiting for an automatic retry. */
  | "sending"
  /** The retry limit was reached, or the server refused it: Retry or Discard. */
  | "failed";

/** A message the user sent that the server has not confirmed to this tab yet. */
export interface PendingMessage {
  clientMessageId: string;
  body: string;
  /** Local time of the send, for display only. */
  createdAt: string;
  status: PendingStatus;
  /** Why it failed, in words for the user. Set only when `failed`. */
  error?: string;
}

export interface ConversationState {
  /** The signed-in user: optimistic sends are reconciled against their messages. */
  readonly selfId: string;
  /** False until the first history page arrives (and again after a reset). */
  readonly loaded: boolean;
  readonly byId: ReadonlyMap<string, Message>;
  /** Message IDs in `sequence` order. */
  readonly order: readonly string[];
  /** The highest change sequence applied contiguously (`localSeq` in §10.2). */
  readonly appliedSeq: number;
  /** Whether history older than the first loaded message exists. */
  readonly hasOlder: boolean;
  /** Events that arrived ahead of a gap, by `seq`, waiting for the sync. */
  readonly buffered: ReadonlyMap<number, Message>;
  /**
   * Changes to messages older than everything held, by message ID. They are
   * not shown (the history page that brings the message is not loaded), but
   * that page may have been read before the change, so they are kept for it.
   */
  readonly skipped: ReadonlyMap<string, Message>;
  /** Optimistic sends, oldest first. */
  readonly pending: readonly PendingMessage[];
  /** The store should call the sync endpoint with `after = appliedSeq`. */
  readonly syncWanted: boolean;
  /** The store should load the latest history page (first load, or after a reset). */
  readonly reloadWanted: boolean;
}

export type ConversationAction =
  /** `GET …/messages` without `before`: the latest page replaces what is held. */
  | {
      type: "history.latest";
      messages: readonly Message[];
      lastSequence: number;
      hasMore: boolean;
    }
  /** `GET …/messages?before=`: an older page is added in front. */
  | { type: "history.older"; messages: readonly Message[]; hasMore: boolean }
  /** `GET …/sync?after=`: every message changed after `after`, oldest change first. */
  | {
      type: "sync.result";
      after: number;
      messages: readonly Message[];
      lastSequence: number;
      hasMore: boolean;
    }
  /** `409 SYNC_RESET_REQUIRED`: too far behind; start again from the latest page. */
  | { type: "sync.reset" }
  /** `message.created`, `message.updated` or `message.deleted` with its `seq`. */
  | { type: "event"; seq: number; message: Message }
  /** `conversation.head`, or the `lastSequence` of a subscribe acknowledgement. */
  | { type: "head"; lastSequence: number }
  /** Reconnect, or the tab came back into focus: catch up from `appliedSeq`. */
  | { type: "sync.requested" }
  /** The user pressed Enter: show the message at once. */
  | { type: "send.started"; clientMessageId: string; body: string; createdAt: string }
  /** The API answered 201 or 200 with the stored message. */
  | { type: "send.succeeded"; message: Message }
  /** Retries are used up, or the API refused the message. */
  | { type: "send.failed"; clientMessageId: string; error: string }
  /** The user pressed Retry: the same `clientMessageId` goes out again. */
  | { type: "send.retried"; clientMessageId: string }
  /** The user pressed Discard. */
  | { type: "send.discarded"; clientMessageId: string };

export function initialConversationState(selfId: string): ConversationState {
  return {
    selfId,
    loaded: false,
    byId: new Map(),
    order: [],
    appliedSeq: 0,
    hasOlder: false,
    buffered: new Map(),
    skipped: new Map(),
    pending: [],
    syncWanted: false,
    reloadWanted: true,
  };
}

/** A working copy the helpers below change in place; the reducer freezes nothing. */
interface Draft {
  selfId: string;
  loaded: boolean;
  byId: Map<string, Message>;
  order: string[];
  appliedSeq: number;
  hasOlder: boolean;
  buffered: Map<number, Message>;
  skipped: Map<string, Message>;
  pending: PendingMessage[];
  syncWanted: boolean;
  reloadWanted: boolean;
}

function draftOf(state: ConversationState): Draft {
  return {
    ...state,
    byId: new Map(state.byId),
    order: [...state.order],
    buffered: new Map(state.buffered),
    skipped: new Map(state.skipped),
    pending: [...state.pending],
  };
}

/** The `sequence` of the oldest message held, or `null` when none is. */
function oldestSequence(draft: Draft): number | null {
  const first = draft.order[0];
  return first === undefined ? null : (draft.byId.get(first)?.sequence ?? null);
}

/** Where a message with this `sequence` belongs in `order` (binary search). */
function positionOf(draft: Draft, sequence: number): number {
  let low = 0;
  let high = draft.order.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const id = draft.order[middle];
    const held = id === undefined ? undefined : draft.byId.get(id);
    if (held !== undefined && held.sequence < sequence) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Puts one version of a message into the state. The newest version wins
 * (`updatedSequence`), so applying the same change twice, or an older change
 * after a newer one, changes nothing. A confirmed message removes the
 * optimistic entry it came from, which is why a message never shows twice.
 *
 * `windowed` is for changes that arrive by themselves (events, sync): a
 * message older than everything held, while older history is not loaded,
 * is not shown; the change is set aside for the history page that brings it.
 */
function upsert(draft: Draft, message: Message, windowed: boolean): void {
  if (message.authorId === draft.selfId) {
    const index = draft.pending.findIndex(
      (entry) => entry.clientMessageId === message.clientMessageId,
    );
    if (index !== -1) draft.pending.splice(index, 1);
  }
  const held = draft.byId.get(message.id);
  if (held !== undefined) {
    if (message.updatedSequence > held.updatedSequence) draft.byId.set(message.id, message);
    return;
  }
  if (windowed && draft.hasOlder) {
    const oldest = oldestSequence(draft);
    if (oldest === null || message.sequence < oldest) {
      const aside = draft.skipped.get(message.id);
      if (aside === undefined || message.updatedSequence > aside.updatedSequence) {
        draft.skipped.set(message.id, message);
      }
      return;
    }
  }
  draft.order.splice(positionOf(draft, message.sequence), 0, message.id);
  draft.byId.set(message.id, message);
}

/**
 * Applies whatever the buffer holds that is now contiguous, drops what is
 * already covered, and says whether a gap remains in front of the rest.
 */
function drainBuffer(draft: Draft): void {
  for (const seq of [...draft.buffered.keys()].sort((a, b) => a - b)) {
    if (seq <= draft.appliedSeq) {
      draft.buffered.delete(seq);
      continue;
    }
    if (seq !== draft.appliedSeq + 1) break;
    const message = draft.buffered.get(seq);
    draft.buffered.delete(seq);
    if (message !== undefined) upsert(draft, message, true);
    draft.appliedSeq = seq;
  }
  if (draft.buffered.size > 0) draft.syncWanted = true;
}

/** At most this many events are held ahead of a gap; a sync replaces them anyway. */
export const BUFFER_LIMIT = 500;
/**
 * At most this many changes to unloaded history are set aside. Past it the
 * conversation starts again from the latest page, as after a sync reset.
 */
export const SKIPPED_LIMIT = 2000;

function finish(draft: Draft): ConversationState {
  if (draft.skipped.size <= SKIPPED_LIMIT) return draft;
  return { ...initialConversationState(draft.selfId), pending: draft.pending };
}

export function conversationReducer(
  state: ConversationState,
  action: ConversationAction,
): ConversationState {
  const draft = draftOf(state);
  switch (action.type) {
    case "history.latest": {
      // The page is the truth for what it covers: the server read
      // `lastSequence` first and the rows after, so every change up to
      // `lastSequence` is in the rows. Anything held from before is dropped.
      draft.byId = new Map();
      draft.order = [];
      draft.skipped = new Map();
      draft.loaded = true;
      draft.reloadWanted = false;
      // A page read before changes this tab had already applied: catch up again.
      draft.syncWanted = state.loaded && state.appliedSeq > action.lastSequence;
      draft.hasOlder = action.hasMore;
      draft.appliedSeq = action.lastSequence;
      for (const message of action.messages) upsert(draft, message, false);
      // Events that arrived while the page was loading.
      drainBuffer(draft);
      return draft;
    }
    case "history.older": {
      if (!draft.loaded) return state;
      for (const message of action.messages) {
        // The page may have been read before a change that was set aside.
        const aside = draft.skipped.get(message.id);
        upsert(draft, message, false);
        if (aside !== undefined) upsert(draft, aside, false);
        draft.skipped.delete(message.id);
      }
      draft.hasOlder = action.hasMore;
      if (!action.hasMore) draft.skipped = new Map();
      return draft;
    }
    case "sync.result": {
      // A result that starts after what is applied would leave a hole.
      if (!draft.loaded || action.after > draft.appliedSeq) return state;
      for (const message of action.messages) upsert(draft, message, true);
      // With more to come, this page is complete only up to its last change.
      const last = action.messages.at(-1);
      const covered = action.hasMore
        ? (last?.updatedSequence ?? action.after)
        : action.lastSequence;
      draft.appliedSeq = Math.max(draft.appliedSeq, covered);
      draft.syncWanted = action.hasMore;
      drainBuffer(draft);
      return finish(draft);
    }
    case "sync.reset": {
      // Optimistic sends are the user's own unsent words: they survive.
      return {
        ...initialConversationState(state.selfId),
        pending: state.pending,
      };
    }
    case "event": {
      // §14: at or below the applied sequence is a duplicate.
      if (draft.loaded && action.seq <= draft.appliedSeq) return state;
      if (draft.loaded && action.seq === draft.appliedSeq + 1) {
        upsert(draft, action.message, true);
        draft.appliedSeq = action.seq;
        drainBuffer(draft);
        return finish(draft);
      }
      // Ahead of a gap, or the first page has not arrived: hold it.
      if (draft.buffered.size >= BUFFER_LIMIT && !draft.buffered.has(action.seq)) {
        draft.buffered = new Map();
      }
      draft.buffered.set(action.seq, action.message);
      if (draft.loaded) draft.syncWanted = true;
      return draft;
    }
    case "head": {
      if (!draft.loaded || action.lastSequence <= draft.appliedSeq || draft.syncWanted) {
        return state;
      }
      draft.syncWanted = true;
      return draft;
    }
    case "sync.requested": {
      if (!draft.loaded || draft.syncWanted) return state;
      draft.syncWanted = true;
      return draft;
    }
    case "send.started": {
      if (draft.pending.some((entry) => entry.clientMessageId === action.clientMessageId)) {
        return state;
      }
      draft.pending.push({
        clientMessageId: action.clientMessageId,
        body: action.body,
        createdAt: action.createdAt,
        status: "sending",
      });
      return draft;
    }
    case "send.succeeded": {
      const { message } = action;
      // The optimistic entry goes whether or not the message can be shown yet.
      draft.pending = draft.pending.filter(
        (entry) => entry.clientMessageId !== message.clientMessageId,
      );
      if (!draft.loaded) return draft;
      upsert(draft, message, true);
      if (message.updatedSequence === draft.appliedSeq + 1) {
        draft.appliedSeq = message.updatedSequence;
        drainBuffer(draft);
      } else if (message.updatedSequence > draft.appliedSeq) {
        // §10.3: the response is ahead of what is applied; others wrote in between.
        draft.syncWanted = true;
      }
      return draft;
    }
    case "send.failed": {
      const index = draft.pending.findIndex(
        (entry) => entry.clientMessageId === action.clientMessageId,
      );
      const entry = draft.pending[index];
      if (entry === undefined) return state;
      draft.pending[index] = { ...entry, status: "failed", error: action.error };
      return draft;
    }
    case "send.retried": {
      const index = draft.pending.findIndex(
        (entry) => entry.clientMessageId === action.clientMessageId,
      );
      const entry = draft.pending[index];
      if (entry === undefined || entry.status !== "failed") return state;
      draft.pending[index] = {
        clientMessageId: entry.clientMessageId,
        body: entry.body,
        createdAt: entry.createdAt,
        status: "sending",
      };
      return draft;
    }
    case "send.discarded": {
      const next = draft.pending.filter(
        (entry) => entry.clientMessageId !== action.clientMessageId,
      );
      if (next.length === draft.pending.length) return state;
      draft.pending = next;
      return draft;
    }
  }
}

/** The held messages in conversation order. */
export function messagesOf(state: ConversationState): Message[] {
  const messages: Message[] = [];
  for (const id of state.order) {
    const message = state.byId.get(id);
    if (message !== undefined) messages.push(message);
  }
  return messages;
}

/** The newest message `sequence` held, or 0. Read positions use this number. */
export function newestSequence(state: ConversationState): number {
  const last = state.order.at(-1);
  return last === undefined ? 0 : (state.byId.get(last)?.sequence ?? 0);
}

// ---- sending -------------------------------------------------------------------------------

/** What one send attempt came to. */
export type SendOutcome =
  /** 201 or 200. */
  | "ok"
  /** No response, or `503`: nothing is known to be wrong with the message. */
  | "transient"
  /** `429`: allowed again after the server's delay. */
  | "rate_limited"
  /** Any other refusal: retrying the same request cannot help. */
  | "refused";

/** Automatic attempts for one message before it shows as failed. */
export const SEND_ATTEMPT_LIMIT = 5;
const SEND_RETRY_BASE_MS = 500;
const SEND_RETRY_CAP_MS = 8000;

/**
 * Decides what follows attempt number `attempt` (1-based). The retry always
 * carries the same `clientMessageId`, so a request that did reach the server
 * cannot produce a second message (API.md §4.6).
 */
export function afterSendAttempt(
  attempt: number,
  outcome: SendOutcome,
  retryAfterMs?: number,
): { kind: "done" } | { kind: "retry"; delayMs: number } | { kind: "fail" } {
  if (outcome === "ok") return { kind: "done" };
  if (outcome === "refused" || attempt >= SEND_ATTEMPT_LIMIT) return { kind: "fail" };
  const backoff = Math.min(SEND_RETRY_CAP_MS, SEND_RETRY_BASE_MS * 2 ** (attempt - 1));
  return { kind: "retry", delayMs: Math.max(backoff, retryAfterMs ?? 0) };
}
