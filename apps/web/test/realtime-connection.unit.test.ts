import { describe, expect, it } from "vitest";
import {
  ACK_TIMEOUT_MS,
  backoffDelayMs,
  type ConnectionEnvironment,
  type ConnectionEvent,
  type ConnectionState,
  DRAIN_JITTER_MS,
  PONG_TIMEOUT_MS,
  RATE_LIMIT_ABUSE_DELAY_MS,
  RealtimeConnection,
  type SocketLike,
  STABLE_AFTER_MS,
  type TicketResult,
  WELCOME_TIMEOUT_MS,
} from "../src/features/realtime/connection";

/**
 * The connection manager against a fake world: a manual clock, sockets the
 * test opens, feeds and closes, and a scripted ticket endpoint. No network,
 * no real timers (REALTIME_PROTOCOL §3, §7, §8, §10, §13, §17).
 */

const USER = "0193a5b2-7c1e-7a10-9f6b-0000000000aa";
const CONVERSATION = "conversation:0193a5b2-7c1e-7a10-9f6b-000000000001";
const WORKSPACE = "workspace:0193a5b2-7c1e-7a10-9f6b-000000000002";
const URL = "ws://gateway.test/ws";

interface SentFrame {
  v: number;
  t: string;
  id: string;
  d: Record<string, unknown>;
}

class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  readonly sent: SentFrame[] = [];
  closedWith: number | null = null;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as SentFrame);
  }

  close(code?: number): void {
    this.closedWith = code ?? 1005;
  }

  /** The server's side: deliver a frame. */
  receive(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ts: "2026-12-11T10:00:00.000Z", ...frame }) });
  }

  /** The server's side: close with a code. */
  serverClose(code: number): void {
    this.onclose?.({ code });
  }

  framesOf(t: string): SentFrame[] {
    return this.sent.filter((frame) => frame.t === t);
  }
}

class World implements ConnectionEnvironment {
  clock = 0;
  online = true;
  randomValue = 0.5;
  readonly sockets: FakeSocket[] = [];
  ticketRequests = 0;
  /** Answers for the next ticket requests; the last one repeats. */
  tickets: TicketResult[] = [];
  private timers: { id: number; at: number; run: () => void }[] = [];
  private nextTimer = 1;
  private nextId = 1;

  requestTicket(): Promise<TicketResult> {
    this.ticketRequests += 1;
    const scripted =
      this.tickets.length > 1 ? this.tickets.shift() : (this.tickets[0] ?? undefined);
    return Promise.resolve(
      scripted ?? { kind: "ok", ticket: `ticket-${this.ticketRequests}`, url: URL },
    );
  }

  createSocket(url: string): SocketLike {
    const socket = new FakeSocket(url);
    this.sockets.push(socket);
    return socket;
  }

  setTimeout(run: () => void, ms: number): unknown {
    const id = this.nextTimer;
    this.nextTimer += 1;
    this.timers.push({ id, at: this.clock + ms, run });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }

  now(): number {
    return this.clock;
  }

  random(): number {
    return this.randomValue;
  }

  newId(): string {
    const id = this.nextId.toString(16).padStart(12, "0");
    this.nextId += 1;
    return `0193a5b2-7c1e-7a10-9f6b-${id}`;
  }

  isOnline(): boolean {
    return this.online;
  }

  /** Delays of the timers that are waiting, soonest first. */
  pendingDelays(): number[] {
    return this.timers.map((timer) => timer.at - this.clock).sort((a, b) => a - b);
  }

  /** Lets promise callbacks run (the ticket request is asynchronous). */
  async settle(): Promise<void> {
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
  }

  /** Moves the clock, running every timer that comes due, in order. */
  async advance(ms: number): Promise<void> {
    const target = this.clock + ms;
    for (;;) {
      await this.settle();
      const due = this.timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.clock = due.at;
      due.run();
    }
    this.clock = target;
    await this.settle();
  }

  /** Runs exactly the next timer that is waiting (the retry, in these tests). */
  async runNextTimer(): Promise<void> {
    const [next] = this.pendingDelays();
    if (next === undefined) throw new Error("no timer is waiting");
    await this.advance(next);
  }

  get socket(): FakeSocket {
    const socket = this.sockets.at(-1);
    if (socket === undefined) throw new Error("no socket was opened");
    return socket;
  }
}

function setup() {
  const world = new World();
  const connection = new RealtimeConnection(world);
  const events: ConnectionEvent[] = [];
  const states: ConnectionState[] = [];
  connection.subscribe((event) => events.push(event));
  connection.onStateChange((state) => states.push(state));
  return { world, connection, events, states };
}

function welcome(socket: FakeSocket, heartbeatIntervalMs = 25_000): void {
  socket.receive({
    t: "welcome",
    d: {
      protocolVersion: 1,
      connectionId: "0193a5b2-7c1e-7a10-9f6b-0000000000c0",
      userId: USER,
      heartbeatIntervalMs,
      idleTimeoutMs: 60_000,
      sessionExpiresAt: "2026-12-18T10:00:00.000Z",
      limits: { maxFrameBytes: 16_384, maxSubscriptions: 500 },
    },
  });
}

/** Ticket, socket open, hello, welcome: the connection is online. */
async function goOnline(world: World, connection: RealtimeConnection): Promise<FakeSocket> {
  connection.start();
  await world.settle();
  const socket = world.socket;
  socket.onopen?.();
  welcome(socket);
  return socket;
}

/** Answers every outstanding subscribe on the socket with success. */
function ackSubscribes(socket: FakeSocket, lastSequence = 0): void {
  for (const frame of socket.framesOf("subscribe")) {
    socket.receive({
      t: "ack",
      re: frame.id,
      d: {
        results: (frame.d.topics as string[]).map((topic) =>
          topic.startsWith("conversation:")
            ? { topic, ok: true, lastSequence }
            : { topic, ok: true },
        ),
      },
    });
  }
}

describe("handshake", () => {
  it("requests a ticket, opens the URL that came with it, sends hello first and is online after welcome", async () => {
    const { world, connection, events, states } = setup();
    expect(connection.getState().status).toBe("connecting");
    connection.start();
    await world.settle();
    expect(world.ticketRequests).toBe(1);
    expect(world.socket.url).toBe(URL);
    // Nothing is sent before the socket is open, and the ticket is not in the URL.
    expect(world.socket.sent).toEqual([]);
    expect(world.socket.url).not.toContain("ticket");
    world.socket.onopen?.();
    expect(world.socket.sent).toHaveLength(1);
    expect(world.socket.sent[0]).toMatchObject({
      v: 1,
      t: "hello",
      d: { ticket: "ticket-1", protocolVersions: [1], client: "web/1.0.0" },
    });
    expect(connection.getState().status).toBe("connecting");
    welcome(world.socket);
    expect(connection.getState()).toEqual({ status: "online", attempt: 0 });
    expect(events).toEqual([{ type: "connected", reconnect: false, userId: USER }]);
    expect(states.map((state) => state.status)).toEqual(["online"]);
  });

  it("gives up on a handshake that gets no welcome and tries again with a new ticket", async () => {
    const { world, connection } = setup();
    connection.start();
    await world.settle();
    world.socket.onopen?.();
    const first = world.socket;
    await world.advance(WELCOME_TIMEOUT_MS);
    expect(first.closedWith).toBe(1000);
    expect(connection.getState().status).toBe("connecting");
    expect(world.pendingDelays()).toEqual([backoffDelayMs(0, world.randomValue)]);
    await world.runNextTimer();
    expect(world.sockets).toHaveLength(2);
    world.socket.onopen?.();
    expect(world.socket.sent[0]?.d.ticket).toBe("ticket-2");
  });

  it("never reuses a ticket and keeps one clientId for the tab across reconnects", async () => {
    const { world, connection } = setup();
    const first = await goOnline(world, connection);
    first.serverClose(1006);
    await world.runNextTimer();
    world.socket.onopen?.();
    const hellos = [first, world.socket].map((socket) => socket.framesOf("hello")[0]?.d);
    expect(hellos[0]?.ticket).not.toBe(hellos[1]?.ticket);
    expect(hellos[0]?.clientId).toBe(hellos[1]?.clientId);
    expect(world.ticketRequests).toBe(2);
  });
});

describe("reconnect with backoff", () => {
  it("backoffDelayMs is uniform in [0, min(30 s, 0.5 s × 2^attempt)): full jitter, capped", () => {
    expect(backoffDelayMs(0, 0)).toBe(0);
    expect(backoffDelayMs(0, 0.999_999)).toBe(499);
    expect(backoffDelayMs(1, 0.5)).toBe(500);
    expect(backoffDelayMs(3, 0.999_999)).toBe(3999);
    expect(backoffDelayMs(6, 0.999_999)).toBe(29_999);
    for (const attempt of [7, 20, 1000]) {
      expect(backoffDelayMs(attempt, 0.999_999)).toBe(29_999);
      expect(backoffDelayMs(attempt, 0)).toBe(0);
    }
  });

  it("waits longer after each failure, up to the cap, with a fresh ticket request per attempt", async () => {
    const { world, connection } = setup();
    world.randomValue = 0.999_999;
    world.tickets = [{ kind: "failed" }];
    connection.start();
    const delays: number[] = [];
    for (let attempt = 0; attempt < 9; attempt += 1) {
      await world.settle();
      expect(world.ticketRequests).toBe(attempt + 1);
      const [next] = world.pendingDelays();
      delays.push(next ?? -1);
      expect(connection.getState()).toEqual({ status: "connecting", attempt: attempt + 1 });
      await world.advance(next ?? 0);
    }
    expect(delays).toEqual([499, 999, 1999, 3999, 7999, 15_999, 29_999, 29_999, 29_999]);
    expect(world.sockets).toHaveLength(0);
  });

  it("honours Retry-After from the ticket endpoint when it is longer than the backoff", async () => {
    const { world, connection } = setup();
    world.tickets = [
      { kind: "failed", retryAfterMs: 7000 },
      { kind: "ok", ticket: "t", url: URL },
    ];
    connection.start();
    await world.settle();
    expect(world.pendingDelays()).toEqual([7000]);
    await world.advance(7000);
    expect(world.sockets).toHaveLength(1);
  });

  it("shows reconnecting after a drop, and the attempt count starts again after 60 s online", async () => {
    const { world, connection, events } = setup();
    world.randomValue = 0.999_999;
    const first = await goOnline(world, connection);
    first.serverClose(1011);
    expect(connection.getState()).toEqual({ status: "reconnecting", attempt: 1 });
    await world.advance(499);
    world.socket.onopen?.();
    welcome(world.socket);
    expect(connection.getState()).toEqual({ status: "online", attempt: 1 });
    expect(events.at(-1)).toEqual({ type: "connected", reconnect: true, userId: USER });
    for (let waited = 0; waited < STABLE_AFTER_MS; waited += 1000) {
      world.socket.receive({ t: "pong", d: {} });
      await world.advance(1000);
    }
    expect(connection.getState()).toEqual({ status: "online", attempt: 0 });
    world.socket.serverClose(1006);
    // Back to the first step of the backoff.
    expect(world.pendingDelays()).toEqual([499]);
  });

  it("honours server.draining: reconnects reconnectAfterMs plus jitter after the 1001 close", async () => {
    const { world, connection } = setup();
    world.randomValue = 0.5;
    const socket = await goOnline(world, connection);
    socket.receive({ t: "server.draining", d: { reconnectAfterMs: 1500 } });
    // Still online: events are delivered during the drain.
    expect(connection.getState().status).toBe("online");
    socket.serverClose(1001);
    expect(connection.getState().status).toBe("reconnecting");
    expect(world.pendingDelays()).toEqual([1500 + DRAIN_JITTER_MS * 0.5]);
    await world.advance(1999);
    expect(world.sockets).toHaveLength(1);
    await world.advance(1);
    expect(world.sockets).toHaveLength(2);
  });

  it("close 4008 (rate limit abuse) waits 30 s", async () => {
    const { world, connection } = setup();
    const socket = await goOnline(world, connection);
    socket.serverClose(4008);
    expect(world.pendingDelays()).toEqual([RATE_LIMIT_ABUSE_DELAY_MS]);
  });

  it("close 4004 (heartbeat timeout) reconnects at once, but only once in a row", async () => {
    const { world, connection } = setup();
    world.randomValue = 0.999_999;
    const socket = await goOnline(world, connection);
    socket.serverClose(4004);
    await world.settle();
    expect(world.sockets).toHaveLength(2);
    world.socket.onopen?.();
    welcome(world.socket);
    world.socket.serverClose(4004);
    await world.settle();
    // The second one in a row waits for the backoff.
    expect(world.sockets).toHaveLength(2);
    expect(world.pendingDelays()).toEqual([499]);
  });
});

describe("close codes that end the connection", () => {
  it("4005 (unsupported version) and 4011 (too many connections) do not reconnect by themselves", async () => {
    for (const [code, reason] of [
      [4005, "unsupported_version"],
      [4011, "too_many_connections"],
    ] as const) {
      const { world, connection } = setup();
      const socket = await goOnline(world, connection);
      socket.serverClose(code);
      expect(connection.getState()).toEqual({
        status: "offline",
        offlineReason: reason,
        attempt: 0,
      });
      await world.advance(10 * 60_000);
      expect(world.sockets).toHaveLength(1);
      expect(world.ticketRequests).toBe(1);
      // Focus and the online event do not restart it; the user's button does.
      connection.notifyFocus();
      connection.notifyOnline();
      await world.settle();
      expect(world.sockets).toHaveLength(1);
      connection.reconnectNow();
      await world.settle();
      expect(world.sockets).toHaveLength(2);
    }
  });
});

describe("close 4003: the session ended (§17)", () => {
  it("asks for one ticket; 401 means signed out, and nothing is tried again", async () => {
    const { world, connection, states } = setup();
    const socket = await goOnline(world, connection);
    world.tickets = [{ kind: "unauthenticated" }];
    socket.receive({ t: "session.expired", topic: `user:${USER}`, d: { reason: "revoked" } });
    socket.serverClose(4003);
    await world.settle();
    expect(world.ticketRequests).toBe(2);
    expect(connection.getState().status).toBe("signed-out");
    expect(states.at(-1)?.status).toBe("signed-out");
    await world.advance(10 * 60_000);
    connection.notifyFocus();
    connection.notifyOnline();
    connection.reconnectNow();
    await world.settle();
    expect(world.ticketRequests).toBe(2);
    expect(world.sockets).toHaveLength(1);
  });

  it("a ticket in answer means this browser has a newer session: it reconnects with it", async () => {
    const { world, connection, events } = setup();
    const socket = await goOnline(world, connection);
    socket.serverClose(4003);
    await world.settle();
    expect(world.ticketRequests).toBe(2);
    expect(world.sockets).toHaveLength(2);
    world.socket.onopen?.();
    expect(world.socket.framesOf("hello")[0]?.d.ticket).toBe("ticket-2");
    welcome(world.socket);
    expect(connection.getState().status).toBe("online");
    expect(events.at(-1)).toEqual({ type: "connected", reconnect: true, userId: USER });
  });

  it("a 401 from the ticket endpoint at any time is signed out", async () => {
    const { world, connection } = setup();
    world.tickets = [{ kind: "unauthenticated" }];
    connection.start();
    await world.settle();
    expect(connection.getState().status).toBe("signed-out");
    expect(world.sockets).toHaveLength(0);
  });
});

describe("offline, online and focus", () => {
  it("pauses while the browser is offline and connects at once when it is back", async () => {
    const { world, connection } = setup();
    const socket = await goOnline(world, connection);
    world.online = false;
    connection.notifyOffline();
    expect(connection.getState()).toMatchObject({ status: "offline", offlineReason: "network" });
    expect(socket.closedWith).toBe(1000);
    // Nothing is scheduled: no ticket requests while offline.
    expect(world.pendingDelays()).toEqual([]);
    await world.advance(5 * 60_000);
    expect(world.ticketRequests).toBe(1);
    world.online = true;
    connection.notifyOnline();
    await world.settle();
    expect(world.ticketRequests).toBe(2);
    expect(connection.getState().status).toBe("reconnecting");
    world.socket.onopen?.();
    welcome(world.socket);
    expect(connection.getState().status).toBe("online");
  });

  it("a failed attempt while the browser reports no network waits for the online event instead of a timer", async () => {
    const { world, connection } = setup();
    const socket = await goOnline(world, connection);
    world.online = false;
    socket.serverClose(1006);
    expect(connection.getState()).toMatchObject({ status: "offline", offlineReason: "network" });
    expect(world.pendingDelays()).toEqual([]);
    // Focus with the network back is enough, even if the online event was missed.
    world.online = true;
    connection.notifyFocus();
    await world.settle();
    expect(world.sockets).toHaveLength(2);
  });

  it("tab focus cuts a backoff wait short", async () => {
    const { world, connection } = setup();
    world.randomValue = 0.999_999;
    world.tickets = [{ kind: "failed" }, { kind: "failed" }, { kind: "ok", ticket: "t", url: URL }];
    connection.start();
    await world.settle();
    await world.advance(499);
    expect(world.pendingDelays()).toEqual([999]);
    connection.notifyFocus();
    await world.settle();
    expect(world.pendingDelays()).not.toContain(999);
    expect(world.ticketRequests).toBe(3);
    expect(world.sockets).toHaveLength(1);
    // Focus while online changes nothing.
    world.socket.onopen?.();
    welcome(world.socket);
    connection.notifyFocus();
    await world.settle();
    expect(world.ticketRequests).toBe(3);
  });

  it("stop closes the socket, cancels every timer and ignores what arrives afterwards", async () => {
    const { world, connection, events } = setup();
    connection.setWantedTopics([CONVERSATION]);
    const socket = await goOnline(world, connection);
    const before = events.length;
    connection.stop();
    expect(socket.closedWith).toBe(1000);
    expect(connection.getState()).toMatchObject({ status: "offline", offlineReason: "stopped" });
    expect(world.pendingDelays()).toEqual([]);
    socket.receive({ t: "conversation.head", topic: CONVERSATION, d: {} });
    socket.serverClose(1006);
    await world.advance(10 * 60_000);
    expect(events).toHaveLength(before);
    expect(world.ticketRequests).toBe(1);
  });
});

describe("subscriptions", () => {
  it("subscribes to the wanted topics once online and reports each result", async () => {
    const { world, connection, events } = setup();
    connection.setWantedTopics([WORKSPACE, CONVERSATION]);
    const socket = await goOnline(world, connection);
    const [frame] = socket.framesOf("subscribe");
    expect(frame?.d.topics).toEqual([WORKSPACE, CONVERSATION]);
    socket.receive({
      t: "ack",
      re: frame?.id,
      d: {
        results: [
          { topic: WORKSPACE, ok: true },
          { topic: CONVERSATION, ok: true, lastSequence: 418 },
        ],
      },
    });
    expect(events.slice(1)).toEqual([
      { type: "subscribed", topic: WORKSPACE },
      { type: "subscribed", topic: CONVERSATION, lastSequence: 418 },
    ]);
    // Nothing more to ask for.
    expect(socket.framesOf("subscribe")).toHaveLength(1);
  });

  it("sends only the difference when the wanted set changes", async () => {
    const { world, connection } = setup();
    connection.setWantedTopics([WORKSPACE]);
    const socket = await goOnline(world, connection);
    ackSubscribes(socket);
    connection.setWantedTopics([WORKSPACE, CONVERSATION]);
    expect(socket.framesOf("subscribe").at(-1)?.d.topics).toEqual([CONVERSATION]);
    ackSubscribes(socket);
    connection.setWantedTopics([CONVERSATION]);
    expect(socket.framesOf("unsubscribe")).toHaveLength(1);
    expect(socket.framesOf("unsubscribe")[0]?.d.topics).toEqual([WORKSPACE]);
    // Declaring the same set again sends nothing.
    const sent = socket.sent.length;
    connection.setWantedTopics([CONVERSATION]);
    expect(socket.sent).toHaveLength(sent);
  });

  it("resubscribes every wanted topic after a reconnect", async () => {
    const { world, connection, events } = setup();
    connection.setWantedTopics([WORKSPACE, CONVERSATION]);
    const first = await goOnline(world, connection);
    ackSubscribes(first, 5);
    first.serverClose(1006);
    await world.runNextTimer();
    const second = world.socket;
    expect(second).not.toBe(first);
    second.onopen?.();
    welcome(second);
    expect(second.framesOf("subscribe")[0]?.d.topics).toEqual([WORKSPACE, CONVERSATION]);
    ackSubscribes(second, 9);
    expect(events.at(-1)).toEqual({ type: "subscribed", topic: CONVERSATION, lastSequence: 9 });
  });

  it("splits more than 200 topics over several frames", async () => {
    const { world, connection } = setup();
    const topics = Array.from(
      { length: 450 },
      (_, index) => `conversation:0193a5b2-7c1e-7a10-9f6b-${index.toString(16).padStart(12, "0")}`,
    );
    connection.setWantedTopics(topics);
    const socket = await goOnline(world, connection);
    expect(
      socket.framesOf("subscribe").map((frame) => (frame.d.topics as string[]).length),
    ).toEqual([200, 200, 50]);
  });

  it("reports a refused topic and does not ask for it again on this connection", async () => {
    const { world, connection, events } = setup();
    connection.setWantedTopics([CONVERSATION]);
    const socket = await goOnline(world, connection);
    socket.receive({
      t: "ack",
      re: socket.framesOf("subscribe")[0]?.id,
      d: { results: [{ topic: CONVERSATION, ok: false, code: "NOT_FOUND" }] },
    });
    expect(events.at(-1)).toEqual({ type: "refused", topic: CONVERSATION });
    connection.setWantedTopics([CONVERSATION, WORKSPACE]);
    expect(socket.framesOf("subscribe").at(-1)?.d.topics).toEqual([WORKSPACE]);
  });

  it("subscription.revoked reaches the application and the topic is dropped", async () => {
    const { world, connection, events } = setup();
    connection.setWantedTopics([CONVERSATION]);
    const socket = await goOnline(world, connection);
    ackSubscribes(socket);
    socket.receive({
      t: "subscription.revoked",
      d: { topic: CONVERSATION, reason: "membership_removed" },
    });
    expect(events.slice(-2)).toMatchObject([
      { type: "event", event: { t: "subscription.revoked", d: { topic: CONVERSATION } } },
      { type: "refused", topic: CONVERSATION },
    ]);
    const sent = socket.sent.length;
    connection.setWantedTopics([CONVERSATION]);
    // Neither an unsubscribe for a topic it no longer holds nor a new subscribe.
    expect(socket.sent).toHaveLength(sent);
  });

  it("a LIMIT_REACHED error refuses every topic of that frame", async () => {
    const { world, connection, events } = setup();
    connection.setWantedTopics([CONVERSATION, WORKSPACE]);
    const socket = await goOnline(world, connection);
    socket.receive({
      t: "error",
      re: socket.framesOf("subscribe")[0]?.id,
      d: { code: "LIMIT_REACHED", message: "Too many subscriptions.", retryable: false },
    });
    expect(events.slice(1)).toEqual([
      { type: "refused", topic: CONVERSATION },
      { type: "refused", topic: WORKSPACE },
    ]);
  });

  it("resends an unanswered subscribe once with the same id, then treats the connection as dead", async () => {
    const { world, connection } = setup();
    connection.setWantedTopics([CONVERSATION]);
    const socket = await goOnline(world, connection);
    // Keep the heartbeat satisfied so only the unanswered frame matters.
    const keepAlive = async (ms: number) => {
      for (let waited = 0; waited < ms; waited += 1000) {
        socket.receive({ t: "pong", d: {} });
        await world.advance(1000);
      }
    };
    await keepAlive(ACK_TIMEOUT_MS);
    const frames = socket.framesOf("subscribe");
    expect(frames).toHaveLength(2);
    expect(frames[1]?.id).toBe(frames[0]?.id);
    await keepAlive(ACK_TIMEOUT_MS);
    expect(socket.closedWith).toBe(1000);
    expect(connection.getState().status).toBe("reconnecting");
  });
});

describe("events", () => {
  it("delivers topic events and conversation.head, and ignores what it does not understand", async () => {
    const { world, connection, events } = setup();
    const socket = await goOnline(world, connection);
    const before = events.length;
    socket.receive({
      t: "conversation.head",
      topic: CONVERSATION,
      d: { conversationId: CONVERSATION.slice("conversation:".length), lastSequence: 7 },
    });
    socket.receive({ t: "reaction.added", topic: CONVERSATION, d: { emoji: "x" } });
    socket.onmessage?.({ data: "not json" });
    socket.onmessage?.({ data: new ArrayBuffer(4) });
    socket.receive({ t: "conversation.head", topic: CONVERSATION, d: { lastSequence: "7" } });
    expect(events.slice(before)).toMatchObject([
      { type: "event", event: { t: "conversation.head", d: { lastSequence: 7 } } },
    ]);
    expect(connection.getState().status).toBe("online");
  });
});

describe("heartbeat (§8)", () => {
  it("pings every heartbeatIntervalMs and stays online while anything arrives", async () => {
    const { world, connection } = setup();
    const socket = await goOnline(world, connection);
    await world.advance(25_000);
    expect(socket.framesOf("ping")).toHaveLength(1);
    socket.receive({ t: "pong", re: socket.framesOf("ping")[0]?.id, d: {} });
    await world.advance(25_000);
    expect(socket.framesOf("ping")).toHaveLength(2);
    // Any frame counts as life, not only the pong.
    socket.receive({ t: "something.new", d: {} });
    await world.advance(PONG_TIMEOUT_MS);
    expect(connection.getState().status).toBe("online");
    expect(socket.closedWith).toBeNull();
  });

  it("closes and reconnects at once when nothing arrives for 10 s after a ping", async () => {
    const { world, connection } = setup();
    const socket = await goOnline(world, connection);
    await world.advance(25_000);
    await world.advance(PONG_TIMEOUT_MS - 1);
    expect(connection.getState().status).toBe("online");
    await world.advance(1);
    expect(socket.closedWith).toBe(1000);
    expect(connection.getState().status).toBe("reconnecting");
    expect(world.ticketRequests).toBe(2);
    expect(world.sockets).toHaveLength(2);
  });

  it("uses the interval the gateway announces", async () => {
    const { world, connection } = setup();
    connection.start();
    await world.settle();
    world.socket.onopen?.();
    welcome(world.socket, 5000);
    await world.advance(5000);
    expect(world.socket.framesOf("ping")).toHaveLength(1);
  });
});
