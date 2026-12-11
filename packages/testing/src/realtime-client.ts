import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";

/**
 * A Node client that speaks the realtime protocol (REALTIME_PROTOCOL.md)
 * for tests and probes. It does nothing by itself: no automatic ping, no
 * reconnect, no resync. Tests drive each frame and read everything the
 * gateway sent.
 */

export interface ReceivedFrame {
  v: number;
  t: string;
  ts: string;
  re?: string;
  topic?: string;
  seq?: number;
  d: Record<string, unknown>;
}

export interface SubscribeResultFrame {
  topic: string;
  ok: boolean;
  lastSequence?: number;
  code?: string;
}

export interface ConnectOptions {
  /** The `Origin` header; `null` sends none. */
  origin: string | null;
  /** Sent as `X-Forwarded-For`, for gateways started with `TRUST_PROXY=true`. */
  ip?: string;
  /** `false`: never answer protocol-level pings, as a half-open connection. */
  autoPong?: boolean;
}

/** The gateway answered the upgrade with an HTTP status instead of 101. */
export class UpgradeRejectedError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`WebSocket upgrade rejected with HTTP ${status}`);
    this.name = "UpgradeRejectedError";
    this.status = status;
  }
}

interface Waiter {
  predicate: (frame: ReceivedFrame) => boolean;
  resolve: (frame: ReceivedFrame) => void;
}

export class RealtimeTestClient {
  /** Every frame received, in arrival order. */
  readonly frames: ReceivedFrame[] = [];
  /** Resolves when the socket has closed, with the close code received. */
  readonly closed: Promise<{ code: number; reason: string }>;
  /** Protocol-level pings received from the server. */
  pingsReceived = 0;
  private readonly socket: WebSocket;
  private waiters: Waiter[] = [];

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const frame = JSON.parse(String(data)) as ReceivedFrame;
      this.frames.push(frame);
      const matched = this.waiters.filter((waiter) => waiter.predicate(frame));
      this.waiters = this.waiters.filter((waiter) => !matched.includes(waiter));
      for (const waiter of matched) waiter.resolve(frame);
    });
    socket.on("ping", () => {
      this.pingsReceived += 1;
    });
    socket.on("error", () => undefined);
    this.closed = new Promise((resolve) => {
      socket.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
  }

  /** Opens the WebSocket. Rejects with `UpgradeRejectedError` on a refused upgrade. */
  static connect(url: string, options: ConnectOptions): Promise<RealtimeTestClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        perMessageDeflate: false,
        autoPong: options.autoPong ?? true,
        headers: {
          ...(options.origin === null ? {} : { Origin: options.origin }),
          ...(options.ip === undefined ? {} : { "X-Forwarded-For": options.ip }),
        },
      });
      const client = new RealtimeTestClient(socket);
      socket.once("open", () => resolve(client));
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        reject(new UpgradeRejectedError(response.statusCode ?? 0));
      });
      socket.once("error", reject);
    });
  }

  get isOpen(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  /** Sends bytes or text exactly as given (for malformed and oversized frames). */
  sendRaw(data: string | Buffer, binary = false): void {
    this.socket.send(data, { binary });
  }

  /** Sends one client frame and returns its `id`. */
  send(t: string, d: Record<string, unknown> = {}, id: string = randomUUID(), v = 1): string {
    this.socket.send(JSON.stringify({ v, t, id, d }));
    return id;
  }

  /**
   * The first frame, already received or still to come, that matches.
   * Rejects after `timeoutMs` or when the socket closes first.
   */
  waitFor(
    predicate: (frame: ReceivedFrame) => boolean,
    timeoutMs = 5000,
    description = "a matching frame",
  ): Promise<ReceivedFrame> {
    const found = this.frames.find(predicate);
    if (found !== undefined) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      };
      const fail = (why: string): void => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
        reject(new Error(`${why} while waiting for ${description}`));
      };
      const timer = setTimeout(() => fail(`timed out after ${timeoutMs} ms`), timeoutMs);
      void this.closed.then(({ code }) => fail(`socket closed (${code})`));
      this.waiters.push(waiter);
    });
  }

  /** Sends a frame and resolves with the `ack`, `error` or `pong` that answers it. */
  async request(
    t: string,
    d: Record<string, unknown> = {},
    timeoutMs = 5000,
  ): Promise<ReceivedFrame> {
    const id = this.send(t, d);
    return this.waitFor((frame) => frame.re === id, timeoutMs, `the answer to ${t}`);
  }

  /** Sends `hello` and resolves with `welcome`. */
  async hello(ticket: string, protocolVersions: number[] = [1]): Promise<ReceivedFrame> {
    this.send("hello", {
      ticket,
      protocolVersions,
      clientId: randomUUID(),
      client: "test-client/1.0.0",
    });
    return this.waitFor((frame) => frame.t === "welcome", 5000, "welcome");
  }

  /** Subscribes and returns the per-topic results; throws on an `error` answer. */
  async subscribe(topics: string[]): Promise<SubscribeResultFrame[]> {
    const answer = await this.request("subscribe", { topics });
    if (answer.t !== "ack") throw new Error(`subscribe answered ${JSON.stringify(answer)}`);
    return answer.d.results as SubscribeResultFrame[];
  }

  /** Frames of one topic, in arrival order. */
  onTopic(topic: string): ReceivedFrame[] {
    return this.frames.filter((frame) => frame.topic === topic);
  }

  close(code = 1000): void {
    this.socket.close(code);
  }

  /** Drops the TCP connection without a close frame. */
  terminate(): void {
    this.socket.terminate();
  }

  /** Stops reading from the socket, as a client that has stalled would. */
  pause(): void {
    this.socket.pause();
  }
}
