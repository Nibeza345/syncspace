import type { Message } from "@syncspace/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  afterSendAttempt,
  BUFFER_LIMIT,
  type ConversationAction,
  conversationReducer,
  type ConversationState,
  initialConversationState,
  messagesOf,
  newestSequence,
  SEND_ATTEMPT_LIMIT,
  SKIPPED_LIMIT,
} from "../src/features/messaging/reducer";

/**
 * The message reducer (REALTIME_PROTOCOL §10.2, §10.3, §14). The examples
 * pin each rule; the property test at the end runs the reducer against a
 * model of the server under arbitrary delivery.
 */

const SELF = "0193a5b2-7c1e-7a10-9f6b-0000000000aa";
const OTHER = "0193a5b2-7c1e-7a10-9f6b-0000000000bb";
const CONVERSATION = "0193a5b2-7c1e-7a10-9f6b-0000000000cc";

const uuid = (kind: string, n: number) =>
  `0193a5b2-7c1e-7a10-${kind}-${n.toString(16).padStart(12, "0")}`;

/** A message as the server would return it. */
function message(sequence: number, over: Partial<Message> = {}): Message {
  return {
    id: uuid("9f6b", sequence),
    conversationId: CONVERSATION,
    sequence,
    updatedSequence: sequence,
    authorId: OTHER,
    clientMessageId: uuid("8c00", sequence),
    body: `message ${sequence}`,
    mentions: [],
    createdAt: "2026-12-11T10:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    ...over,
  };
}

function run(state: ConversationState, ...actions: ConversationAction[]): ConversationState {
  return actions.reduce(conversationReducer, state);
}

/** A loaded conversation holding messages 1..count. */
function loaded(count: number, hasMore = false): ConversationState {
  const messages = Array.from({ length: count }, (_, index) => message(index + 1));
  return run(initialConversationState(SELF), {
    type: "history.latest",
    messages,
    lastSequence: count,
    hasMore,
  });
}

const sequences = (state: ConversationState) => messagesOf(state).map((held) => held.sequence);

describe("history", () => {
  it("starts unloaded and asks for the latest page", () => {
    const state = initialConversationState(SELF);
    expect(state).toMatchObject({ loaded: false, reloadWanted: true, syncWanted: false });
    expect(messagesOf(state)).toEqual([]);
  });

  it("the latest page sets the messages, their order and the applied sequence", () => {
    const state = run(initialConversationState(SELF), {
      type: "history.latest",
      messages: [message(3), message(1), message(2)],
      lastSequence: 7,
      hasMore: true,
    });
    expect(sequences(state)).toEqual([1, 2, 3]);
    expect(state).toMatchObject({
      loaded: true,
      reloadWanted: false,
      appliedSeq: 7,
      hasOlder: true,
    });
    expect(newestSequence(state)).toBe(3);
  });

  it("an older page goes in front and does not move the applied sequence", () => {
    const start = run(initialConversationState(SELF), {
      type: "history.latest",
      messages: [message(4), message(5)],
      lastSequence: 5,
      hasMore: true,
    });
    const state = run(start, {
      type: "history.older",
      messages: [message(2), message(3)],
      hasMore: false,
    });
    expect(sequences(state)).toEqual([2, 3, 4, 5]);
    expect(state.appliedSeq).toBe(5);
    expect(state.hasOlder).toBe(false);
  });

  it("an older page read before a change does not undo the change", () => {
    const start = run(initialConversationState(SELF), {
      type: "history.latest",
      messages: [message(4), message(5)],
      lastSequence: 5,
      hasMore: true,
    });
    const edited = message(2, {
      updatedSequence: 6,
      body: "edited",
      editedAt: "2026-12-11T10:01:00.000Z",
    });
    const state = run(
      start,
      // The edit of an unloaded message arrives first and is not shown…
      { type: "event", seq: 6, message: edited },
      // …then the page that was read before the edit.
      { type: "history.older", messages: [message(2), message(3)], hasMore: true },
    );
    expect(sequences(state)).toEqual([2, 3, 4, 5]);
    expect(state.byId.get(edited.id)?.body).toBe("edited");
    expect(state.appliedSeq).toBe(6);
  });

  it("a latest page older than what is applied asks for a sync", () => {
    const state = run(
      loaded(3),
      { type: "event", seq: 4, message: message(4) },
      {
        type: "history.latest",
        messages: [message(1), message(2), message(3)],
        lastSequence: 3,
        hasMore: false,
      },
    );
    expect(state.appliedSeq).toBe(3);
    expect(state.syncWanted).toBe(true);
  });
});

describe("realtime events", () => {
  it("applies the next event and advances", () => {
    const state = run(loaded(2), { type: "event", seq: 3, message: message(3) });
    expect(sequences(state)).toEqual([1, 2, 3]);
    expect(state.appliedSeq).toBe(3);
    expect(state.syncWanted).toBe(false);
  });

  it("ignores an event at or below the applied sequence (§14)", () => {
    const start = loaded(3);
    const stale = message(2, { body: "an old version" });
    expect(run(start, { type: "event", seq: 2, message: stale })).toBe(start);
    expect(run(start, { type: "event", seq: 3, message: message(3) })).toBe(start);
  });

  it("the same event delivered twice shows one message", () => {
    const event: ConversationAction = { type: "event", seq: 3, message: message(3) };
    const state = run(loaded(2), event, event, event);
    expect(sequences(state)).toEqual([1, 2, 3]);
  });

  it("an event that leaves a gap is held and a sync is wanted", () => {
    const state = run(loaded(2), { type: "event", seq: 5, message: message(5) });
    expect(sequences(state)).toEqual([1, 2]);
    expect(state.appliedSeq).toBe(2);
    expect(state.syncWanted).toBe(true);
    expect([...state.buffered.keys()]).toEqual([5]);
  });

  it("late frames close the gap without a sync result", () => {
    const state = run(
      loaded(2),
      { type: "event", seq: 5, message: message(5) },
      { type: "event", seq: 4, message: message(4) },
      { type: "event", seq: 3, message: message(3) },
    );
    expect(sequences(state)).toEqual([1, 2, 3, 4, 5]);
    expect(state.appliedSeq).toBe(5);
    expect(state.buffered.size).toBe(0);
  });

  it("edits and deletions replace the held version", () => {
    const edited = message(1, {
      updatedSequence: 3,
      body: "edited",
      editedAt: "2026-12-11T10:01:00.000Z",
    });
    const deleted = message(2, {
      updatedSequence: 4,
      body: "",
      deletedAt: "2026-12-11T10:02:00.000Z",
    });
    const state = run(
      loaded(2),
      { type: "event", seq: 3, message: edited },
      { type: "event", seq: 4, message: deleted },
    );
    expect(messagesOf(state)).toEqual([edited, deleted]);
  });

  it("holds events that arrive before the first page and applies them after it", () => {
    const state = run(
      initialConversationState(SELF),
      { type: "event", seq: 3, message: message(3) },
      { type: "event", seq: 2, message: message(2) },
      {
        type: "history.latest",
        messages: [message(1), message(2)],
        lastSequence: 2,
        hasMore: false,
      },
    );
    expect(sequences(state)).toEqual([1, 2, 3]);
    expect(state.appliedSeq).toBe(3);
    expect(state.syncWanted).toBe(false);
  });

  it("the buffer is bounded", () => {
    let state = loaded(1);
    for (let seq = 3; seq < 3 + BUFFER_LIMIT + 10; seq += 1) {
      state = conversationReducer(state, { type: "event", seq, message: message(seq) });
    }
    expect(state.buffered.size).toBeLessThanOrEqual(BUFFER_LIMIT);
    expect(state.syncWanted).toBe(true);
  });

  it("too many changes to unloaded history start the conversation again", () => {
    let state = run(initialConversationState(SELF), {
      type: "history.latest",
      messages: [message(5000)],
      lastSequence: 5000,
      hasMore: true,
    });
    for (let n = 1; n <= SKIPPED_LIMIT + 1; n += 1) {
      state = conversationReducer(state, {
        type: "event",
        seq: 5000 + n,
        message: message(n, { updatedSequence: 5000 + n }),
      });
    }
    expect(state).toMatchObject({ loaded: false, reloadWanted: true });
  });
});

describe("sync", () => {
  it("a head hint ahead of the applied sequence wants a sync; one at or behind does not", () => {
    const start = loaded(3);
    expect(run(start, { type: "head", lastSequence: 3 })).toBe(start);
    expect(run(start, { type: "head", lastSequence: 2 })).toBe(start);
    expect(run(start, { type: "head", lastSequence: 4 }).syncWanted).toBe(true);
  });

  it("reconnect and focus want a sync once the conversation is loaded", () => {
    expect(run(loaded(1), { type: "sync.requested" }).syncWanted).toBe(true);
    const unloaded = initialConversationState(SELF);
    expect(run(unloaded, { type: "sync.requested" })).toBe(unloaded);
  });

  it("a sync result applies changes, advances and clears the request", () => {
    const edited = message(1, { updatedSequence: 4, body: "edited" });
    const state = run(
      loaded(2),
      { type: "head", lastSequence: 4 },
      {
        type: "sync.result",
        after: 2,
        messages: [message(3), edited],
        lastSequence: 4,
        hasMore: false,
      },
    );
    expect(messagesOf(state)).toEqual([edited, message(2), message(3)]);
    expect(state.appliedSeq).toBe(4);
    expect(state.syncWanted).toBe(false);
  });

  it("with more to come it advances to the page's last change and still wants a sync", () => {
    const state = run(loaded(2), {
      type: "sync.result",
      after: 2,
      messages: [message(3), message(4)],
      lastSequence: 9,
      hasMore: true,
    });
    expect(state.appliedSeq).toBe(4);
    expect(state.syncWanted).toBe(true);
  });

  it("a result that starts beyond the applied sequence is ignored", () => {
    const start = loaded(2);
    const state = run(start, {
      type: "sync.result",
      after: 5,
      messages: [message(6)],
      lastSequence: 6,
      hasMore: false,
    });
    expect(state).toBe(start);
  });

  it("a sync covers the events held behind a gap", () => {
    const state = run(
      loaded(2),
      { type: "event", seq: 5, message: message(5) },
      {
        type: "sync.result",
        after: 2,
        messages: [message(3), message(4)],
        lastSequence: 4,
        hasMore: false,
      },
    );
    expect(sequences(state)).toEqual([1, 2, 3, 4, 5]);
    expect(state.appliedSeq).toBe(5);
    expect(state.syncWanted).toBe(false);
  });

  it("a reset discards the conversation, wants the latest page and keeps unsent messages", () => {
    const state = run(
      loaded(3),
      { type: "send.started", clientMessageId: uuid("8c00", 99), body: "mine", createdAt: "x" },
      { type: "sync.reset" },
    );
    expect(state).toMatchObject({ loaded: false, reloadWanted: true, appliedSeq: 0 });
    expect(messagesOf(state)).toEqual([]);
    expect(state.pending.map((entry) => entry.body)).toEqual(["mine"]);
  });
});

describe("optimistic sends", () => {
  const clientMessageId = uuid("8c00", 77);
  const started: ConversationAction = {
    type: "send.started",
    clientMessageId,
    body: "hello",
    createdAt: "2026-12-11T10:05:00.000Z",
  };
  const stored = message(3, { authorId: SELF, clientMessageId, body: "hello" });

  it("shows the message at once as sending", () => {
    const state = run(loaded(2), started);
    expect(state.pending).toEqual([
      { clientMessageId, body: "hello", createdAt: "2026-12-11T10:05:00.000Z", status: "sending" },
    ]);
    expect(run(state, started)).toBe(state);
  });

  it("the response replaces it in place", () => {
    const state = run(loaded(2), started, { type: "send.succeeded", message: stored });
    expect(state.pending).toEqual([]);
    expect(sequences(state)).toEqual([1, 2, 3]);
    expect(state.appliedSeq).toBe(3);
  });

  it("the event arriving before the response reconciles by clientMessageId; the response then changes nothing", () => {
    const afterEvent = run(loaded(2), started, { type: "event", seq: 3, message: stored });
    expect(afterEvent.pending).toEqual([]);
    expect(sequences(afterEvent)).toEqual([1, 2, 3]);
    const afterResponse = run(afterEvent, { type: "send.succeeded", message: stored });
    expect(messagesOf(afterResponse)).toEqual(messagesOf(afterEvent));
    expect(afterResponse.pending).toEqual([]);
  });

  it("another author's message with the same clientMessageId is not a reconciliation", () => {
    const theirs = message(3, { clientMessageId });
    const state = run(loaded(2), started, { type: "event", seq: 3, message: theirs });
    expect(state.pending).toHaveLength(1);
  });

  it("a response ahead of the applied sequence shows the message and wants a sync", () => {
    const ahead = message(5, { authorId: SELF, clientMessageId });
    const state = run(loaded(2), started, { type: "send.succeeded", message: ahead });
    expect(sequences(state)).toEqual([1, 2, 5]);
    expect(state.appliedSeq).toBe(2);
    expect(state.syncWanted).toBe(true);
  });

  it("failure shows Retry and Discard; retry sends the same id; discard removes it", () => {
    const failed = run(loaded(2), started, {
      type: "send.failed",
      clientMessageId,
      error: "Could not send.",
    });
    expect(failed.pending[0]).toMatchObject({ status: "failed", error: "Could not send." });
    const retried = run(failed, { type: "send.retried", clientMessageId });
    expect(retried.pending).toEqual([
      { clientMessageId, body: "hello", createdAt: "2026-12-11T10:05:00.000Z", status: "sending" },
    ]);
    expect(run(failed, { type: "send.discarded", clientMessageId }).pending).toEqual([]);
    // A failed send that did reach the server is replaced by the stored message.
    const reconciled = run(failed, { type: "event", seq: 3, message: stored });
    expect(reconciled.pending).toEqual([]);
    expect(sequences(reconciled)).toEqual([1, 2, 3]);
  });

  it("retries network errors and 503 up to the limit, honours Retry-After, and never retries a refusal", () => {
    expect(afterSendAttempt(1, "ok")).toEqual({ kind: "done" });
    expect(afterSendAttempt(1, "transient")).toEqual({ kind: "retry", delayMs: 500 });
    expect(afterSendAttempt(2, "transient")).toEqual({ kind: "retry", delayMs: 1000 });
    expect(afterSendAttempt(1, "transient", 1000)).toEqual({ kind: "retry", delayMs: 1000 });
    expect(afterSendAttempt(1, "rate_limited", 7000)).toEqual({ kind: "retry", delayMs: 7000 });
    expect(afterSendAttempt(SEND_ATTEMPT_LIMIT - 1, "transient").kind).toBe("retry");
    expect(afterSendAttempt(SEND_ATTEMPT_LIMIT, "transient")).toEqual({ kind: "fail" });
    expect(afterSendAttempt(1, "refused")).toEqual({ kind: "fail" });
  });
});

// ---- the property ---------------------------------------------------------------------------

/**
 * A model of one conversation on the server: every create, edit and delete
 * takes the next change sequence, and every version of every message is
 * kept, so the test can ask what the server looked like at any sequence.
 */
class ServerModel {
  seq = 0;
  /** Current version of each message, in creation order. */
  readonly messages: Message[] = [];
  /** One entry per change: the event the gateway would deliver. */
  readonly log: { seq: number; message: Message }[] = [];
  /** Every version of each message, oldest first, by message ID. */
  private readonly versions = new Map<string, Message[]>();

  private record(next: Message): Message {
    const index = this.messages.findIndex((held) => held.id === next.id);
    if (index === -1) this.messages.push(next);
    else this.messages[index] = next;
    this.versions.set(next.id, [...(this.versions.get(next.id) ?? []), next]);
    this.log.push({ seq: next.updatedSequence, message: next });
    return next;
  }

  /** Idempotent by (author, clientMessageId), like `POST …/messages`. */
  create(authorId: string, clientMessageId: string, body: string): Message {
    const existing = this.messages.find(
      (held) => held.authorId === authorId && held.clientMessageId === clientMessageId,
    );
    if (existing !== undefined) return existing;
    this.seq += 1;
    return this.record(message(this.seq, { authorId, clientMessageId, body }));
  }

  edit(pick: number): void {
    const target = this.live(pick);
    if (target === undefined) return;
    this.seq += 1;
    this.record({
      ...target,
      updatedSequence: this.seq,
      body: `${target.body}!`,
      editedAt: "2026-12-11T11:00:00.000Z",
    });
  }

  delete(pick: number): void {
    const target = this.live(pick);
    if (target === undefined) return;
    this.seq += 1;
    this.record({
      ...target,
      updatedSequence: this.seq,
      body: "",
      mentions: [],
      deletedAt: "2026-12-11T11:30:00.000Z",
    });
  }

  private live(pick: number): Message | undefined {
    const live = this.messages.filter((held) => held.deletedAt === null);
    return live.length === 0 ? undefined : live[pick % live.length];
  }

  /** `GET …/messages?limit=`: the newest page. */
  latest(limit: number) {
    const page = this.messages.slice(-limit);
    return {
      messages: page,
      lastSequence: this.seq,
      hasMore: this.messages.length > page.length,
    };
  }

  /** `GET …/messages?before=&limit=`. */
  older(before: number, limit: number) {
    const earlier = this.messages.filter((held) => held.sequence < before);
    const page = earlier.slice(-limit);
    return { messages: page, hasMore: earlier.length > page.length };
  }

  /** `GET …/sync?after=&limit=`. */
  sync(after: number, limit: number) {
    const changed = this.messages
      .filter((held) => held.updatedSequence > after)
      .sort((a, b) => a.updatedSequence - b.updatedSequence);
    return {
      after,
      messages: changed.slice(0, limit),
      lastSequence: this.seq,
      hasMore: changed.length > limit,
    };
  }

  /** Whether this exact object is a version the server produced. */
  hasVersion(candidate: Message): boolean {
    return this.versions.get(candidate.id)?.includes(candidate) ?? false;
  }
}

type Step =
  | { k: "create.other" }
  | { k: "edit"; pick: number }
  | { k: "delete"; pick: number }
  /** The gateway delivers any past event: any order, any number of times. */
  | { k: "deliver.any"; pick: number }
  /** The gateway delivers the next event not delivered yet. */
  | { k: "deliver.next" }
  /** The gateway delivers everything not delivered yet, in order. */
  | { k: "deliver.rest" }
  /** The latest page is requested and arrives at once. */
  | { k: "load"; limit: number }
  /** An event is lost. */
  | { k: "drop.next" }
  | { k: "head" }
  | { k: "sync.request"; limit: number }
  | { k: "history.request"; limit: number }
  | { k: "older.request"; limit: number }
  /** A response in flight arrives; which one is arbitrary. */
  | { k: "response"; pick: number }
  | { k: "reset" }
  | { k: "focus" }
  | { k: "send" }
  /** A request in flight reaches the server; its response goes in flight. */
  | { k: "send.reaches"; pick: number }
  /** A request in flight is lost; the client gives up and shows it as failed. */
  | { k: "send.lost"; pick: number }
  | { k: "send.retry"; pick: number }
  | { k: "send.discard"; pick: number };

const pick = fc.nat({ max: 1000 });
const limit = fc.integer({ min: 1, max: 6 });

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.constant<Step>({ k: "create.other" }) },
  { weight: 4, arbitrary: pick.map<Step>((value) => ({ k: "edit", pick: value })) },
  { weight: 3, arbitrary: pick.map<Step>((value) => ({ k: "delete", pick: value })) },
  { weight: 6, arbitrary: pick.map<Step>((value) => ({ k: "deliver.any", pick: value })) },
  { weight: 10, arbitrary: fc.constant<Step>({ k: "deliver.next" }) },
  { weight: 4, arbitrary: fc.constant<Step>({ k: "deliver.rest" }) },
  { weight: 3, arbitrary: limit.map<Step>((value) => ({ k: "load", limit: value })) },
  { weight: 2, arbitrary: fc.constant<Step>({ k: "drop.next" }) },
  { weight: 2, arbitrary: fc.constant<Step>({ k: "head" }) },
  { weight: 4, arbitrary: limit.map<Step>((value) => ({ k: "sync.request", limit: value })) },
  { weight: 2, arbitrary: limit.map<Step>((value) => ({ k: "history.request", limit: value })) },
  { weight: 3, arbitrary: limit.map<Step>((value) => ({ k: "older.request", limit: value })) },
  { weight: 8, arbitrary: pick.map<Step>((value) => ({ k: "response", pick: value })) },
  { weight: 1, arbitrary: fc.constant<Step>({ k: "reset" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ k: "focus" }) },
  { weight: 5, arbitrary: fc.constant<Step>({ k: "send" }) },
  { weight: 5, arbitrary: pick.map<Step>((value) => ({ k: "send.reaches", pick: value })) },
  { weight: 2, arbitrary: pick.map<Step>((value) => ({ k: "send.lost", pick: value })) },
  { weight: 2, arbitrary: pick.map<Step>((value) => ({ k: "send.retry", pick: value })) },
  { weight: 1, arbitrary: pick.map<Step>((value) => ({ k: "send.discard", pick: value })) },
);

/** The client side of the simulation: the reducer plus what is in flight. */
class Simulation {
  readonly server = new ServerModel();
  state = initialConversationState(SELF);
  /** Bumped whenever the held window is replaced; an older page from before is dropped. */
  private epoch = 0;
  private nextEvent = 0;
  private sends = 0;
  private otherCreates = 0;
  /** HTTP responses on their way back, as the actions they will become. */
  private responses: { action: ConversationAction; epoch?: number }[] = [];
  /** Send requests on their way to the server. */
  private outbox: { clientMessageId: string; body: string }[] = [];

  dispatch(action: ConversationAction): void {
    const wasLoaded = this.state.loaded;
    this.state = conversationReducer(this.state, action);
    if (action.type === "history.latest" || (wasLoaded && !this.state.loaded)) this.epoch += 1;
    this.checkInvariants();
  }

  step(step: Step): void {
    const { server } = this;
    switch (step.k) {
      case "create.other":
        this.otherCreates += 1;
        server.create(OTHER, uuid("7d00", this.otherCreates), `theirs ${this.otherCreates}`);
        return;
      case "edit":
        server.edit(step.pick);
        return;
      case "delete":
        server.delete(step.pick);
        return;
      case "deliver.any": {
        const event = server.log[step.pick % Math.max(1, server.log.length)];
        if (event !== undefined) this.dispatch({ type: "event", ...event });
        return;
      }
      case "deliver.next": {
        const event = server.log[this.nextEvent];
        if (event === undefined) return;
        this.nextEvent += 1;
        this.dispatch({ type: "event", ...event });
        return;
      }
      case "deliver.rest":
        for (const event of server.log.slice(this.nextEvent)) {
          this.dispatch({ type: "event", ...event });
        }
        this.nextEvent = server.log.length;
        return;
      case "load":
        this.dispatch({ type: "history.latest", ...server.latest(step.limit) });
        return;
      case "drop.next":
        if (this.nextEvent < server.log.length) this.nextEvent += 1;
        return;
      case "head":
        this.dispatch({ type: "head", lastSequence: server.seq });
        return;
      case "focus":
        this.dispatch({ type: "sync.requested" });
        return;
      case "reset":
        this.dispatch({ type: "sync.reset" });
        return;
      case "sync.request":
        if (!this.state.loaded) return;
        this.responses.push({
          action: { type: "sync.result", ...server.sync(this.state.appliedSeq, step.limit) },
        });
        return;
      case "history.request":
        this.responses.push({ action: { type: "history.latest", ...server.latest(step.limit) } });
        return;
      case "older.request": {
        const oldest = messagesOf(this.state)[0];
        if (!this.state.loaded || !this.state.hasOlder || oldest === undefined) return;
        this.responses.push({
          action: { type: "history.older", ...server.older(oldest.sequence, step.limit) },
          epoch: this.epoch,
        });
        return;
      }
      case "response": {
        if (this.responses.length === 0) return;
        const [response] = this.responses.splice(step.pick % this.responses.length, 1);
        if (response === undefined) return;
        // The store drops an older page that was asked for before the window was replaced.
        if (response.epoch !== undefined && response.epoch !== this.epoch) return;
        this.dispatch(response.action);
        return;
      }
      case "send": {
        this.sends += 1;
        const clientMessageId = uuid("8c00", this.sends);
        const body = `mine ${this.sends}`;
        this.dispatch({ type: "send.started", clientMessageId, body, createdAt: "local" });
        this.outbox.push({ clientMessageId, body });
        return;
      }
      case "send.reaches": {
        if (this.outbox.length === 0) return;
        const [request] = this.outbox.splice(step.pick % this.outbox.length, 1);
        if (request === undefined) return;
        const stored = server.create(SELF, request.clientMessageId, request.body);
        this.responses.push({ action: { type: "send.succeeded", message: stored } });
        return;
      }
      case "send.lost": {
        if (this.outbox.length === 0) return;
        const [request] = this.outbox.splice(step.pick % this.outbox.length, 1);
        if (request === undefined) return;
        // Half the time the request did reach the server and only the answer was lost.
        if (step.pick % 2 === 0) server.create(SELF, request.clientMessageId, request.body);
        this.dispatch({
          type: "send.failed",
          clientMessageId: request.clientMessageId,
          error: "Could not send.",
        });
        return;
      }
      case "send.retry": {
        const failed = this.state.pending.filter((entry) => entry.status === "failed");
        const entry = failed[step.pick % Math.max(1, failed.length)];
        if (entry === undefined) return;
        this.dispatch({ type: "send.retried", clientMessageId: entry.clientMessageId });
        this.outbox.push({ clientMessageId: entry.clientMessageId, body: entry.body });
        return;
      }
      case "send.discard": {
        const failed = this.state.pending.filter((entry) => entry.status === "failed");
        const entry = failed[step.pick % Math.max(1, failed.length)];
        if (entry === undefined) return;
        this.dispatch({ type: "send.discarded", clientMessageId: entry.clientMessageId });
        return;
      }
    }
  }

  /**
   * What must hold after every single action, whatever was delivered. Plain
   * comparisons instead of `expect`: this runs a few hundred thousand times.
   */
  checkInvariants(): void {
    const { state, server } = this;
    const held = messagesOf(state);
    const broken = (what: string): never => {
      throw new Error(`invariant broken: ${what}`);
    };
    // Ordered by sequence, and no message twice.
    for (let index = 1; index < held.length; index += 1) {
      const previous = held[index - 1];
      const current = held[index];
      if (previous === undefined || current === undefined) continue;
      if (current.sequence <= previous.sequence) broken("the list is not in sequence order");
    }
    if (new Set(held.map((entry) => entry.id)).size !== held.length) broken("a message is twice");
    if (state.byId.size !== state.order.length) broken("byId and order disagree");
    // Nothing shows twice: once as stored and once as pending.
    const mine = new Set(
      held.filter((entry) => entry.authorId === SELF).map((entry) => entry.clientMessageId),
    );
    const pendingIds = state.pending.map((entry) => entry.clientMessageId);
    if (new Set(pendingIds).size !== pendingIds.length) broken("a pending message is twice");
    for (const id of pendingIds) {
      if (mine.has(id)) broken("a message shows as stored and as pending");
    }
    if (!state.loaded) {
      if (held.length > 0) broken("messages are held before the first page");
      return;
    }
    // The applied sequence never claims more than was received: whatever the
    // server had at that sequence, inside the loaded window, is held in that
    // version or a newer one. The one exception is a message that has changed
    // again since: a paged sync brings it with its latest change, so until
    // that page arrives the client is still behind for it, and knows it.
    if (state.appliedSeq > server.seq) broken("the applied sequence is ahead of the server");
    const oldest = held[0]?.sequence;
    for (const current of server.messages) {
      if (current.sequence > state.appliedSeq || current.updatedSequence > state.appliedSeq) {
        continue;
      }
      if (state.hasOlder && (oldest === undefined || current.sequence < oldest)) continue;
      const mineOf = state.byId.get(current.id);
      if (mineOf === undefined) broken(`message ${current.sequence} is missing`);
      else if (mineOf.updatedSequence < current.updatedSequence) {
        broken(`message ${current.sequence} is held in an old version`);
      }
    }
    // No version is invented: each held message is a version the server had.
    for (const entry of held) {
      if (!server.hasVersion(entry)) broken(`message ${entry.sequence} is not a server version`);
    }
  }

  /**
   * The network settles: the first page loads if it has not, every send in
   * flight arrives and is answered, failed sends are retried, and the client
   * syncs from its applied sequence as long as it wants to.
   */
  settle(syncLimit: number): void {
    const { server } = this;
    // Whatever is still on its way back arrives (a lost answer is `send.lost`).
    for (const response of this.responses.splice(0)) {
      if (response.epoch !== undefined && response.epoch !== this.epoch) continue;
      this.dispatch(response.action);
    }
    for (let round = 0; round < 10_000; round += 1) {
      if (!this.state.loaded) {
        this.dispatch({ type: "history.latest", ...server.latest(3) });
        continue;
      }
      const failed = this.state.pending.find((entry) => entry.status === "failed");
      if (failed !== undefined) {
        this.dispatch({ type: "send.retried", clientMessageId: failed.clientMessageId });
        this.outbox.push({ clientMessageId: failed.clientMessageId, body: failed.body });
        continue;
      }
      const request = this.outbox.shift();
      if (request !== undefined) {
        const stored = server.create(SELF, request.clientMessageId, request.body);
        this.dispatch({ type: "send.succeeded", message: stored });
        continue;
      }
      if (this.state.syncWanted || this.state.appliedSeq < server.seq) {
        // Reconnect: the subscribe acknowledgement carries the head.
        this.dispatch({ type: "head", lastSequence: server.seq });
        this.dispatch({ type: "sync.result", ...server.sync(this.state.appliedSeq, syncLimit) });
        continue;
      }
      return;
    }
    throw new Error("the client did not settle");
  }

  /** Scrolls to the very top. */
  loadAllHistory(pageSize: number): void {
    for (let round = 0; round < 10_000 && this.state.hasOlder; round += 1) {
      const oldest = messagesOf(this.state)[0];
      if (oldest === undefined) break;
      this.dispatch({ type: "history.older", ...this.server.older(oldest.sequence, pageSize) });
    }
  }
}

describe("property: the client converges on the server", () => {
  it("for creates, edits and deletes delivered in any order, duplicated, dropped and followed by a sync, with optimistic sends interleaved, the final state equals the server's and no message appears twice", () => {
    fc.assert(
      fc.property(
        // `size: "max"` matters: by default fast-check keeps arrays to a handful
        // of entries, which never builds a conversation worth breaking.
        fc.array(stepArbitrary, { minLength: 0, maxLength: 150, size: "max" }),
        limit,
        limit,
        (steps, syncLimit, pageSize) => {
          const simulation = new Simulation();
          for (const step of steps) simulation.step(step);
          simulation.settle(syncLimit);

          const { server } = simulation;
          let { state } = simulation;
          expect(state.appliedSeq).toBe(server.seq);
          expect(state.syncWanted).toBe(false);
          expect(state.pending).toEqual([]);
          expect(state.buffered.size).toBe(0);
          // The loaded window is exactly the server's newest messages…
          const window = messagesOf(state);
          expect(window).toEqual(server.messages.slice(server.messages.length - window.length));
          if (state.hasOlder === false) expect(window).toEqual(server.messages);

          // …and with all history loaded, the whole conversation.
          simulation.loadAllHistory(pageSize);
          state = simulation.state;
          expect(messagesOf(state)).toEqual(server.messages);
          const keys = messagesOf(state).map((held) => `${held.authorId}/${held.clientMessageId}`);
          expect(new Set(keys).size).toBe(keys.length);
        },
      ),
      { numRuns: 1500 },
    );
  }, 120_000);

  it("delivering the full event log in any order, with duplicates, needs no sync at all", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constant<Step>({ k: "create.other" }),
            pick.map<Step>((value) => ({ k: "edit", pick: value })),
            pick.map<Step>((value) => ({ k: "delete", pick: value })),
          ),
          { minLength: 1, maxLength: 40, size: "max" },
        ),
        fc.array(pick, { maxLength: 60, size: "max" }),
        fc.infiniteStream(fc.double({ min: 0, max: 1, noNaN: true })),
        (changes, duplicates, order) => {
          const server = new ServerModel();
          let created = 0;
          for (const change of changes) {
            if (change.k === "create.other") {
              created += 1;
              server.create(OTHER, uuid("7d00", created), `theirs ${created}`);
            } else if (change.k === "edit") server.edit(change.pick);
            else if (change.k === "delete") server.delete(change.pick);
          }
          const deliveries = [
            ...server.log,
            ...duplicates.flatMap((value) => {
              const event = server.log[value % Math.max(1, server.log.length)];
              return event === undefined ? [] : [event];
            }),
          ];
          // A shuffle decided by the generated stream.
          const keys = [...order.take(deliveries.length)];
          const shuffled = deliveries
            .map((event, index) => ({ event, key: keys[index] ?? 0 }))
            .sort((a, b) => a.key - b.key)
            .map((entry) => entry.event);

          let state = run(initialConversationState(SELF), {
            type: "history.latest",
            messages: [],
            lastSequence: 0,
            hasMore: false,
          });
          for (const event of shuffled) {
            state = conversationReducer(state, { type: "event", ...event });
          }
          expect(messagesOf(state)).toEqual(server.messages);
          expect(state.appliedSeq).toBe(server.seq);
          expect(state.buffered.size).toBe(0);
        },
      ),
      { numRuns: 500 },
    );
  });
});
