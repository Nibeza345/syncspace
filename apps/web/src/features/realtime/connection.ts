import {
  CLOSE_CODES,
  GATEWAY_LIMITS,
  parseServerEvent,
  PROTOCOL_VERSION,
  type ServerEvent,
} from "@syncspace/contracts";

/**
 * The realtime connection manager (REALTIME_PROTOCOL.md §3, §7, §8, §10,
 * §13): one per browser tab. Framework-free and free of globals: everything
 * it touches (the ticket request, the socket, timers, the clock, randomness)
 * comes through `ConnectionEnvironment`, so the unit tests drive it with
 * fakes and the browser wiring lives in `browser.ts`.
 *
 * Application code never sends frames. It declares the topics it wants
 * (`setWantedTopics`) and listens to what arrives (`subscribe`); this module
 * owns the handshake, heartbeat, reconnect and resubscribe.
 *
 * A ticket is used once, held only in a local variable until `hello` is
 * sent, and never logged or stored.
 */

/** What the user sees (the status line shows every value but `online`). */
export type ConnectionStatus = "connecting" | "online" | "reconnecting" | "offline" | "signed-out";

/** Why the connection is `offline`. */
export type OfflineReason =
  /** The browser reports no network; resumes on `online`. */
  | "network"
  /** Close `4005`: this client is too old; reload the page. */
  | "unsupported_version"
  /** Close `4011`: too many tabs; reconnect by hand. */
  | "too_many_connections"
  /** `stop()` was called (sign-out, leaving the workspace). */
  | "stopped";

export interface ConnectionState {
  status: ConnectionStatus;
  /** Set only while `offline`. */
  offlineReason?: OfflineReason;
  /** Consecutive failed attempts since the last stable connection. */
  attempt: number;
}

export type TicketResult =
  | { kind: "ok"; ticket: string; url: string }
  /** `401`: the session is gone. */
  | { kind: "unauthenticated" }
  /** Network error, `429`, `503` or anything else: try again later. */
  | { kind: "failed"; retryAfterMs?: number };

/** The part of the browser `WebSocket` this module uses. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: (() => void) | null;
}

export interface ConnectionEnvironment {
  requestTicket(): Promise<TicketResult>;
  createSocket(url: string): SocketLike;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
  /** Uniform in [0, 1). */
  random(): number;
  newId(): string;
  /** `navigator.onLine`. */
  isOnline(): boolean;
}

export type ConnectionEvent =
  /** `welcome` arrived. `reconnect` is true for every connection but the first. */
  | { type: "connected"; reconnect: boolean; userId: string }
  /** A `subscribe` was acknowledged for this topic. */
  | { type: "subscribed"; topic: string; lastSequence?: number }
  /** The gateway refused the topic (`NOT_FOUND`), now or by revoking it. */
  | { type: "refused"; topic: string }
  /** A topic event or `conversation.head`, parsed and validated. */
  | { type: "event"; event: ServerEvent };

/** §10.1 backoff: full jitter over an exponentially growing, capped window. */
export const BACKOFF = { baseMs: 500, capMs: 30_000 } as const;
/** After this long online, the attempt counter starts again from zero. */
export const STABLE_AFTER_MS = 60_000;
/** §8: nothing received this long after a `ping` means the connection is dead. */
export const PONG_TIMEOUT_MS = 10_000;
/** §7: a client frame with no answer after this long has failed. */
export const ACK_TIMEOUT_MS = 10_000;
/** §7, close `4008`. */
export const RATE_LIMIT_ABUSE_DELAY_MS = 30_000;
/** Extra random delay after a drain, on top of `reconnectAfterMs` (§6.1). */
export const DRAIN_JITTER_MS = 1000;
/** The `welcome` that must follow `hello`; the gateway allows itself 5 s for `hello`. */
export const WELCOME_TIMEOUT_MS = 10_000;

/** The delay before attempt number `attempt` (0-based): uniform in [0, min(cap, base × 2^attempt)). */
export function backoffDelayMs(attempt: number, random: number): number {
  const ceiling = Math.min(BACKOFF.capMs, BACKOFF.baseMs * 2 ** Math.min(attempt, 30));
  return Math.floor(random * ceiling);
}

interface PendingFrame {
  t: "subscribe" | "unsubscribe";
  topics: string[];
  resent: boolean;
  timer: unknown;
}

type Phase =
  /** Not started, or stopped. */
  | "idle"
  /** Waiting for the ticket response. */
  | "ticket"
  /** Socket opening, or `hello` sent and `welcome` awaited. */
  | "handshake"
  | "online"
  /** A reconnect timer is running. */
  | "waiting"
  /** The browser is offline; waiting for `online`. */
  | "paused"
  /** `signed-out`, `4005` or `4011`: nothing more happens by itself. */
  | "ended";

export class RealtimeConnection {
  private readonly env: ConnectionEnvironment;
  private readonly clientId: string;
  private readonly clientName: string;
  private readonly listeners = new Set<(event: ConnectionEvent) => void>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();

  private state: ConnectionState = { status: "connecting", attempt: 0 };
  private phase: Phase = "idle";
  /** Bumped whenever the current attempt is abandoned; stale callbacks compare it. */
  private generation = 0;
  private socket: SocketLike | null = null;
  private everOnline = false;
  private attempt = 0;
  /** One reconnect without delay is allowed per stable connection. */
  private fastRetryAvailable = true;
  private reconnectAfterMs: number | null = null;

  private retryTimer: unknown = null;
  private stableTimer: unknown = null;
  private pingTimer: unknown = null;
  private pongTimer: unknown = null;
  private welcomeTimer: unknown = null;
  private heartbeatIntervalMs: number = GATEWAY_LIMITS.heartbeatIntervalMs;
  private lastReceivedAt = 0;

  private wanted = new Set<string>();
  /** Topics the gateway acknowledged on this connection. */
  private readonly held = new Set<string>();
  /** Topics refused on this connection: not asked for again until it changes. */
  private readonly refused = new Set<string>();
  private readonly inflight = new Set<string>();
  private readonly pending = new Map<string, PendingFrame>();

  constructor(env: ConnectionEnvironment, options: { clientName?: string } = {}) {
    this.env = env;
    // §3: a random ID per tab, stable across this tab's reconnects.
    this.clientId = env.newId();
    this.clientName = options.clientName ?? "web/1.0.0";
  }

  // ---- public API -----------------------------------------------------------------------

  getState(): ConnectionState {
    return this.state;
  }

  /** Listens to connection events; returns the function that stops listening. */
  subscribe(listener: (event: ConnectionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onStateChange(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Opens the connection. Does nothing if it is already running. */
  start(): void {
    if (this.phase !== "idle") return;
    this.attempt = 0;
    this.connect("connecting");
  }

  /** Closes the socket and stops everything (sign-out, leaving the workspace). */
  stop(): void {
    this.abandon();
    this.phase = "idle";
    this.setState({ status: "offline", offlineReason: "stopped", attempt: 0 });
  }

  /**
   * Declares the full set of topics the application wants. The manager
   * subscribes and unsubscribes to match, now and after every reconnect.
   */
  setWantedTopics(topics: Iterable<string>): void {
    this.wanted = new Set(topics);
    for (const topic of this.refused) {
      if (!this.wanted.has(topic)) this.refused.delete(topic);
    }
    if (this.phase === "online") this.reconcileSubscriptions();
  }

  /** The browser went offline: stop trying until it is back. */
  notifyOffline(): void {
    if (this.phase === "idle" || this.phase === "ended") return;
    this.abandon();
    this.phase = "paused";
    this.setState({ status: "offline", offlineReason: "network", attempt: this.attempt });
  }

  /** The browser is back online: connect now. */
  notifyOnline(): void {
    if (this.phase !== "paused") return;
    this.attempt = 0;
    this.connect(this.everOnline ? "reconnecting" : "connecting");
  }

  /** The tab got focus or became visible: do not sit out a backoff delay. */
  notifyFocus(): void {
    if (this.phase === "paused" && this.env.isOnline()) {
      this.notifyOnline();
      return;
    }
    if (this.phase !== "waiting") return;
    this.clear("retryTimer");
    this.connect(this.everOnline ? "reconnecting" : "connecting");
  }

  /** For `4011` and `4005`: the user asked to try again. */
  reconnectNow(): void {
    if (this.phase !== "ended" || this.state.status === "signed-out") return;
    this.attempt = 0;
    this.connect("reconnecting");
  }

  // ---- connecting -------------------------------------------------------------------------

  private connect(status: "connecting" | "reconnecting"): void {
    this.abandon();
    if (!this.env.isOnline()) {
      this.phase = "paused";
      this.setState({ status: "offline", offlineReason: "network", attempt: this.attempt });
      return;
    }
    this.phase = "ticket";
    this.setState({ status, attempt: this.attempt });
    const generation = this.generation;
    // §10.1: a new ticket for every attempt.
    this.env.requestTicket().then(
      (result) => {
        if (generation !== this.generation) return;
        if (result.kind === "unauthenticated") {
          this.end({ status: "signed-out", attempt: this.attempt });
          return;
        }
        if (result.kind === "failed") {
          this.retryLater(result.retryAfterMs);
          return;
        }
        this.open(result.url, result.ticket);
      },
      () => {
        if (generation === this.generation) this.retryLater();
      },
    );
  }

  private open(url: string, ticket: string): void {
    const generation = this.generation;
    let socket: SocketLike;
    try {
      socket = this.env.createSocket(url);
    } catch {
      this.retryLater();
      return;
    }
    this.socket = socket;
    this.phase = "handshake";
    socket.onopen = () => {
      if (generation !== this.generation) return;
      // The ticket travels in the first frame, never in the URL (§2).
      this.sendFrame("hello", {
        ticket,
        protocolVersions: [PROTOCOL_VERSION],
        clientId: this.clientId,
        client: this.clientName,
      });
    };
    socket.onmessage = (message) => {
      if (generation !== this.generation) return;
      this.receive(message.data);
    };
    socket.onclose = (close) => {
      if (generation !== this.generation) return;
      this.closed(close.code);
    };
    // An error is always followed by `close`, which decides what happens.
    socket.onerror = () => undefined;
    this.welcomeTimer = this.env.setTimeout(() => {
      if (generation !== this.generation) return;
      this.retryLater();
    }, WELCOME_TIMEOUT_MS);
  }

  // ---- receiving --------------------------------------------------------------------------

  private receive(data: unknown): void {
    if (typeof data !== "string") return;
    let decoded: unknown;
    try {
      decoded = JSON.parse(data);
    } catch {
      return;
    }
    const event = parseServerEvent(decoded);
    this.lastReceivedAt = this.env.now();
    // §4: unknown events and frames that do not fit are ignored silently.
    if (event === null) return;
    switch (event.t) {
      case "welcome":
        this.welcomed(event.d.userId, event.d.heartbeatIntervalMs);
        return;
      case "pong":
        return;
      case "ack":
        this.acknowledged(event.re, event.d.results ?? []);
        return;
      case "error":
        this.failed(event.re, event.d.retryable, event.d.retryAfterMs);
        return;
      case "server.draining":
        // The socket closes with 1001 shortly; reconnect after this delay.
        this.reconnectAfterMs = event.d.reconnectAfterMs;
        return;
      case "subscription.revoked":
        this.held.delete(event.d.topic);
        this.refused.add(event.d.topic);
        this.emit({ type: "event", event });
        this.emit({ type: "refused", topic: event.d.topic });
        return;
      default:
        if (this.phase === "online") this.emit({ type: "event", event });
    }
  }

  private welcomed(userId: string, heartbeatIntervalMs: number): void {
    if (this.phase !== "handshake") return;
    this.clear("welcomeTimer");
    this.phase = "online";
    this.heartbeatIntervalMs = Math.max(1000, heartbeatIntervalMs);
    const reconnect = this.everOnline;
    this.everOnline = true;
    this.setState({ status: "online", attempt: this.attempt });
    this.stableTimer = this.env.setTimeout(() => {
      this.attempt = 0;
      this.fastRetryAvailable = true;
      this.setState({ status: "online", attempt: 0 });
    }, STABLE_AFTER_MS);
    this.schedulePing();
    this.emit({ type: "connected", reconnect, userId });
    this.reconcileSubscriptions();
  }

  // ---- heartbeat (§8) -----------------------------------------------------------------------

  private schedulePing(): void {
    const generation = this.generation;
    this.pingTimer = this.env.setTimeout(() => {
      if (generation !== this.generation || this.phase !== "online") return;
      const sentAt = this.env.now();
      this.sendFrame("ping", {});
      this.pongTimer = this.env.setTimeout(() => {
        if (generation !== this.generation) return;
        if (this.lastReceivedAt >= sentAt) return;
        // Nothing at all for 10 s after a ping: dead. Close and reconnect.
        this.closed(CLOSE_CODES.heartbeatTimeout);
      }, PONG_TIMEOUT_MS);
      this.schedulePing();
    }, this.heartbeatIntervalMs);
  }

  // ---- subscriptions --------------------------------------------------------------------------

  private reconcileSubscriptions(): void {
    const subscribe: string[] = [];
    for (const topic of this.wanted) {
      if (!this.held.has(topic) && !this.inflight.has(topic) && !this.refused.has(topic)) {
        subscribe.push(topic);
      }
    }
    const unsubscribe = [...this.held].filter((topic) => !this.wanted.has(topic));
    const size = GATEWAY_LIMITS.maxTopicsPerSubscribe;
    for (let start = 0; start < unsubscribe.length; start += size) {
      const topics = unsubscribe.slice(start, start + size);
      for (const topic of topics) this.held.delete(topic);
      this.request("unsubscribe", topics);
    }
    for (let start = 0; start < subscribe.length; start += size) {
      const topics = subscribe.slice(start, start + size);
      for (const topic of topics) this.inflight.add(topic);
      this.request("subscribe", topics);
    }
  }

  private request(t: PendingFrame["t"], topics: string[], id = this.env.newId()): void {
    const generation = this.generation;
    const resent = this.pending.get(id)?.resent ?? false;
    const timer = this.env.setTimeout(() => {
      if (generation !== this.generation) return;
      const frame = this.pending.get(id);
      if (frame === undefined) return;
      if (frame.resent) {
        // Two silences in a row: the connection is not working.
        this.closed(CLOSE_CODES.heartbeatTimeout);
        return;
      }
      // §7: resend with the same id; every client event is idempotent.
      this.pending.set(id, { ...frame, resent: true });
      this.request(t, topics, id);
    }, ACK_TIMEOUT_MS);
    this.pending.set(id, { t, topics, resent, timer });
    this.sendFrame(t, { topics }, id);
  }

  private settle(id: string | undefined): PendingFrame | null {
    if (id === undefined) return null;
    const frame = this.pending.get(id);
    if (frame === undefined) return null;
    this.env.clearTimeout(frame.timer);
    this.pending.delete(id);
    return frame;
  }

  private acknowledged(
    id: string | undefined,
    results: readonly { topic: string; ok: boolean; lastSequence?: number | undefined }[],
  ): void {
    const frame = this.settle(id);
    if (frame === null || frame.t !== "subscribe") return;
    const answered = new Map(results.map((result) => [result.topic, result]));
    for (const topic of frame.topics) {
      this.inflight.delete(topic);
      const result = answered.get(topic);
      if (result?.ok === true) {
        // Unsubscribed while the frame was in flight: `reconcile` drops it.
        this.held.add(topic);
        this.emit({
          type: "subscribed",
          topic,
          ...(result.lastSequence === undefined ? {} : { lastSequence: result.lastSequence }),
        });
      } else {
        this.refused.add(topic);
        this.emit({ type: "refused", topic });
      }
    }
    this.reconcileSubscriptions();
  }

  private failed(id: string | undefined, retryable: boolean, retryAfterMs?: number): void {
    const frame = this.settle(id);
    if (frame === null) return;
    if (frame.t !== "subscribe") return;
    if (!retryable) {
      // `LIMIT_REACHED` and the like: the whole frame was refused.
      for (const topic of frame.topics) {
        this.inflight.delete(topic);
        this.refused.add(topic);
        this.emit({ type: "refused", topic });
      }
      return;
    }
    const generation = this.generation;
    this.env.setTimeout(
      () => {
        if (generation !== this.generation || this.phase !== "online") return;
        for (const topic of frame.topics) this.inflight.delete(topic);
        this.reconcileSubscriptions();
      },
      Math.max(1000, retryAfterMs ?? 1000),
    );
  }

  // ---- closing and reconnecting ---------------------------------------------------------------

  /** The socket closed (or was declared dead) with this code: §7's table. */
  private closed(code: number): void {
    const wasOnline = this.phase === "online";
    const drainDelay = this.reconnectAfterMs;
    this.abandon();
    switch (code) {
      case CLOSE_CODES.unsupportedVersion:
        this.end({ status: "offline", offlineReason: "unsupported_version", attempt: 0 });
        return;
      case CLOSE_CODES.tooManyConnections:
        this.end({ status: "offline", offlineReason: "too_many_connections", attempt: 0 });
        return;
      case CLOSE_CODES.rateLimitAbuse:
        this.wait(RATE_LIMIT_ABUSE_DELAY_MS);
        return;
      case CLOSE_CODES.goingAway:
        if (drainDelay !== null) {
          this.wait(drainDelay + Math.floor(this.env.random() * DRAIN_JITTER_MS));
          return;
        }
        break;
      case CLOSE_CODES.sessionEnded:
      case CLOSE_CODES.ticketInvalid:
      case CLOSE_CODES.heartbeatTimeout:
        // §7: ask for a ticket straight away. For 4003 its answer decides:
        // 401 goes to sign-in, a ticket means this browser has a newer session.
        if (this.fastRetryAvailable && (wasOnline || code !== CLOSE_CODES.heartbeatTimeout)) {
          this.fastRetryAvailable = false;
          this.connect(this.everOnline ? "reconnecting" : "connecting");
          return;
        }
        break;
    }
    this.retryLater();
  }

  /** Backoff with full jitter, or the server's own delay when it gave one. */
  private retryLater(serverDelayMs?: number): void {
    this.abandon();
    const delay = Math.max(serverDelayMs ?? 0, backoffDelayMs(this.attempt, this.env.random()));
    this.attempt += 1;
    this.wait(delay);
  }

  private wait(delayMs: number): void {
    if (!this.env.isOnline()) {
      this.phase = "paused";
      this.setState({ status: "offline", offlineReason: "network", attempt: this.attempt });
      return;
    }
    this.phase = "waiting";
    this.setState({
      status: this.everOnline ? "reconnecting" : "connecting",
      attempt: this.attempt,
    });
    this.retryTimer = this.env.setTimeout(() => {
      this.retryTimer = null;
      this.connect(this.everOnline ? "reconnecting" : "connecting");
    }, delayMs);
  }

  private end(state: ConnectionState): void {
    this.abandon();
    this.phase = "ended";
    this.setState(state);
  }

  /** Drops the current socket, timers and per-connection state. */
  private abandon(): void {
    this.generation += 1;
    for (const name of TIMERS) this.clear(name);
    for (const frame of this.pending.values()) this.env.clearTimeout(frame.timer);
    this.pending.clear();
    this.held.clear();
    this.inflight.clear();
    this.refused.clear();
    this.reconnectAfterMs = null;
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close(CLOSE_CODES.normal);
      } catch {
        // Already closed.
      }
    }
  }

  // ---- helpers ----------------------------------------------------------------------------------

  private sendFrame(t: string, d: Record<string, unknown>, id = this.env.newId()): void {
    try {
      this.socket?.send(JSON.stringify({ v: PROTOCOL_VERSION, t, id, d }));
    } catch {
      // The socket is closing; `close` follows.
    }
  }

  private clear(name: TimerName): void {
    const handle = this[name];
    if (handle !== null) this.env.clearTimeout(handle);
    this[name] = null;
  }

  private setState(next: ConnectionState): void {
    const current = this.state;
    if (
      current.status === next.status &&
      current.offlineReason === next.offlineReason &&
      current.attempt === next.attempt
    ) {
      return;
    }
    this.state = next;
    for (const listener of [...this.stateListeners]) listener(next);
  }

  private emit(event: ConnectionEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

const TIMERS = ["retryTimer", "stableTimer", "pingTimer", "pongTimer", "welcomeTimer"] as const;
type TimerName = (typeof TIMERS)[number];
