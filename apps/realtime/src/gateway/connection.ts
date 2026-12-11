import { randomUUID } from "node:crypto";
import { GATEWAY_LIMITS, PROTOCOL_VERSION, type TopicKind } from "@syncspace/contracts";
import type { Logger } from "@syncspace/observability";
import type { WebSocket } from "ws";
import { Strikes, TokenBucket } from "./limits.js";

/** One topic a connection is subscribed to. */
export interface Subscription {
  topic: string;
  kind: TopicKind;
  id: string;
  /** The workspace the topic belongs to; null for the user topic. */
  workspaceId: string | null;
  /**
   * Workspace topics: the policy gives this user a restricted member list
   * (guests), so events about other people are not delivered (§6.3).
   */
  restricted: boolean;
  /**
   * Conversation topics: the highest sequence this connection was sent, as
   * an event or as a head hint. A higher head in the database means the
   * connection missed something.
   */
  delivered: number;
}

export type ConnectionState = "awaiting_hello" | "authenticating" | "open" | "closed";

/**
 * Per-connection state (REALTIME_PROTOCOL §1 rule 4: one user, one
 * session). Memory only: nothing here survives the socket.
 */
export class Connection {
  readonly id = randomUUID();
  readonly socket: WebSocket;
  readonly ip: string;
  log: Logger;
  state: ConnectionState = "awaiting_hello";
  /** `welcome` was sent. */
  authenticated = false;
  userId = "";
  sessionId = "";
  sessionExpiresAt = new Date(0);
  protocolVersion: number = PROTOCOL_VERSION;
  readonly subscriptions = new Map<string, Subscription>();
  /** Subscriptions per workspace, to find a workspace's connections quickly. */
  readonly workspaceRefs = new Map<string, number>();
  lastFrameAt: number;
  missedPongs = 0;
  /** The close code this side chose, when it closed the connection. */
  closeCode: number | undefined;
  readonly bucket: TokenBucket;
  readonly rateStrikes = new Strikes(GATEWAY_LIMITS.strikesToClose, GATEWAY_LIMITS.strikeWindowMs);
  readonly invalidStrikes = new Strikes(
    GATEWAY_LIMITS.strikesToClose,
    GATEWAY_LIMITS.strikeWindowMs,
  );
  /** Frames are handled one at a time, in arrival order. */
  queue: Promise<void> = Promise.resolve();
  helloTimer: NodeJS.Timeout | undefined;
  sweepTimer: NodeJS.Timeout | undefined;
  sweeping = false;
  resweep = false;
  detached = false;

  constructor(socket: WebSocket, ip: string, log: Logger, now: number) {
    this.socket = socket;
    this.ip = ip;
    this.log = log.child({ connectionId: this.id });
    this.lastFrameAt = now;
    this.bucket = new TokenBucket(
      GATEWAY_LIMITS.framesPerWindow,
      GATEWAY_LIMITS.frameWindowMs,
      now,
    );
  }

  isOpen(): boolean {
    return this.state === "open";
  }
}
