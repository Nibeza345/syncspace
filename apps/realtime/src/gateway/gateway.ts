import {
  checkConversationSubscriptions,
  checkWorkspaceSubscriptions,
  type ConversationSubscriptionCheck,
  type WorkspaceSubscriptionCheck,
} from "@syncspace/authz";
import { createChannelSubscriber, redeemTicket, type RedisClient } from "@syncspace/bus";
import {
  type ClientEnvelope,
  clientEnvelopeSchema,
  clientEventPayloads,
  CLOSE_CODES,
  controlEventPayloads,
  GATEWAY_LIMITS,
  type GatewayErrorCode,
  gatewayEventPayloads,
  type GatewayEventType,
  isClientEventType,
  type ParsedTopic,
  parseTopic,
  PROTOCOL_VERSION,
  REDIS_CHANNELS,
  type SessionExpiredReason,
  type SubscribeResult,
  type SubscriptionRevokedReason,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOPICS,
} from "@syncspace/contracts";
import { type Database, getSessionState } from "@syncspace/db";
import type { Logger } from "@syncspace/observability";
import type { RawData, WebSocket } from "ws";
import type { Metrics } from "../metrics.js";
import { revalidate } from "../sweeps/revalidate.js";
import { Connection, type Subscription } from "./connection.js";

/**
 * The messaging gateway (REALTIME_PROTOCOL §3–§11, §13–§15). It only
 * delivers: it never writes to PostgreSQL and accepts no message writes.
 *
 * State is per process and in memory: connections, their subscriptions and
 * one Redis subscriber connection whose channels are reference-counted
 * across the local subscriptions. Any instance can serve any user; two
 * instances share nothing but Redis.
 */

export interface GatewayOptions {
  db: Database;
  /** Commands: ticket redemption. */
  redis: RedisClient;
  /** The same Redis, for the dedicated subscriber connection. */
  redisUrl: string;
  logger: Logger;
  metrics: Metrics;
  sweepIntervalMs: number;
  idleTimeoutMs: number;
  pingIntervalMs: number;
  drainWaitMs: number;
}

export interface Gateway {
  /** Takes over an upgraded socket. */
  accept: (socket: WebSocket, ip: string) => void;
  isDraining: () => boolean;
  /** The Redis subscriber is connected and subscribed to everything held. */
  subscriberReady: () => boolean;
  redisChannels: () => number;
  /** §8 graceful shutdown: announce, wait, close `1001`, release Redis. */
  drain: () => Promise<void>;
}

type Checks = {
  workspaces: Map<string, WorkspaceSubscriptionCheck>;
  conversations: Map<string, ConversationSubscriptionCheck>;
};

const RETRYABLE: readonly GatewayErrorCode[] = ["RATE_LIMITED", "INTERNAL"];
const SWEEP_ALL_CONCURRENCY = 8;

function channelOf(topic: Pick<ParsedTopic, "kind" | "id">): string {
  return topic.kind === "user"
    ? REDIS_CHANNELS.user(topic.id)
    : topic.kind === "workspace"
      ? REDIS_CHANNELS.workspace(topic.id)
      : REDIS_CHANNELS.conversation(topic.id);
}

/** `rt:conv:{id}` → `conversation:{id}`, and so on; null for anything else. */
function topicOfChannel(channel: string): string | null {
  if (channel.startsWith("rt:conv:")) return TOPICS.conversation(channel.slice(8));
  if (channel.startsWith("rt:ws:")) return TOPICS.workspace(channel.slice(6));
  if (channel.startsWith("rt:user:")) return TOPICS.user(channel.slice(8));
  return null;
}

function frameIdOf(parsed: unknown): string | undefined {
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const id = (parsed as { id?: unknown }).id;
  return typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) ? id : undefined;
}

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return (Buffer.isBuffer(data) ? data : Buffer.from(data)).toString("utf8");
}

/**
 * §6.3: what a connection with a restricted member list (a guest) receives
 * on a workspace topic: the workspace itself and membership events about
 * that user. Whether a connection is restricted is the policy's decision
 * (`checkWorkspaceSubscriptions`); this only applies it.
 */
function visibleToRestricted(userId: string, t: unknown, d: unknown): boolean {
  if (t === "workspace.updated") return true;
  const payload = (typeof d === "object" && d !== null ? d : {}) as {
    userId?: unknown;
    member?: { user?: { id?: unknown } };
  };
  if (t === "member.removed" || t === "member.updated") return payload.userId === userId;
  if (t === "member.joined") return payload.member?.user?.id === userId;
  return false;
}

export function createGateway(options: GatewayOptions): Gateway {
  const { db, redis, logger, metrics } = options;
  /** Every socket, handshake included. */
  const connections = new Set<Connection>();
  const byUser = new Map<string, Set<Connection>>();
  const bySession = new Map<string, Set<Connection>>();
  /** Topic → the local connections subscribed to it. */
  const topics = new Map<string, Set<Connection>>();
  let draining = false;

  const subscriber = createChannelSubscriber({
    url: options.redisUrl,
    connectionName: "realtime-subscriber",
    channels: [REDIS_CHANNELS.control],
    onMessage: (channel, message) => onRedisMessage(channel, message),
    onReady: (reconnected) => {
      logger.info({ reconnected, channels: subscriber.channelCount() }, "redis subscriber ready");
      // Whatever was published while disconnected is gone (pub/sub is
      // at-most-once): re-check every connection now, which also sends a
      // head hint for each conversation that moved meanwhile.
      if (reconnected) void sweepAll();
    },
    onError: (error) => logger.debug({ err: error }, "redis subscriber error"),
  });

  // ---- sending ----------------------------------------------------------------

  /** Writes one frame, unless the peer is not reading (§11 send buffer). */
  function deliver(conn: Connection, raw: string): boolean {
    if (conn.state === "closed" || conn.socket.readyState !== conn.socket.OPEN) return false;
    if (conn.socket.bufferedAmount > GATEWAY_LIMITS.sendBufferBytes) {
      conn.log.warn({ bufferedBytes: conn.socket.bufferedAmount }, "slow consumer terminated");
      metrics.slowConsumerDisconnected();
      conn.closeCode = 1006;
      detach(conn);
      conn.socket.terminate();
      return false;
    }
    conn.socket.send(raw);
    return true;
  }

  /** Sends an event this gateway originates, validated like every frame. */
  function send<T extends GatewayEventType>(
    conn: Connection,
    t: T,
    d: unknown,
    extra: { re?: string | undefined; topic?: string } = {},
  ): void {
    const payload: unknown = gatewayEventPayloads[t].parse(d);
    deliver(
      conn,
      JSON.stringify({
        v: PROTOCOL_VERSION,
        t,
        ts: new Date().toISOString(),
        ...(extra.re === undefined ? {} : { re: extra.re }),
        ...(extra.topic === undefined ? {} : { topic: extra.topic }),
        d: payload,
      }),
    );
  }

  function sendError(
    conn: Connection,
    code: GatewayErrorCode,
    message: string,
    extra: { re?: string | undefined; retryAfterMs?: number } = {},
  ): void {
    send(
      conn,
      "error",
      {
        code,
        message,
        retryable: RETRYABLE.includes(code),
        ...(extra.retryAfterMs === undefined ? {} : { retryAfterMs: extra.retryAfterMs }),
      },
      { re: extra.re },
    );
  }

  // ---- registry -----------------------------------------------------------------

  function index(map: Map<string, Set<Connection>>, key: string, conn: Connection): void {
    let set = map.get(key);
    if (set === undefined) {
      set = new Set();
      map.set(key, set);
    }
    set.add(conn);
  }

  function unindex(map: Map<string, Set<Connection>>, key: string, conn: Connection): void {
    const set = map.get(key);
    if (set === undefined) return;
    set.delete(conn);
    if (set.size === 0) map.delete(key);
  }

  /** Records a subscription whose Redis channel reference is already held. */
  function addSubscription(conn: Connection, sub: Subscription): void {
    conn.subscriptions.set(sub.topic, sub);
    index(topics, sub.topic, conn);
    if (sub.workspaceId !== null) {
      conn.workspaceRefs.set(sub.workspaceId, (conn.workspaceRefs.get(sub.workspaceId) ?? 0) + 1);
    }
    metrics.subscriptionsChanged(1);
  }

  function removeSubscription(conn: Connection, topic: string): boolean {
    const sub = conn.subscriptions.get(topic);
    if (sub === undefined) return false;
    conn.subscriptions.delete(topic);
    unindex(topics, topic, conn);
    if (sub.workspaceId !== null) {
      const left = (conn.workspaceRefs.get(sub.workspaceId) ?? 1) - 1;
      if (left <= 0) conn.workspaceRefs.delete(sub.workspaceId);
      else conn.workspaceRefs.set(sub.workspaceId, left);
    }
    subscriber.release(channelOf(sub));
    metrics.subscriptionsChanged(-1);
    return true;
  }

  /** §8: on close, subscriptions go synchronously. Idempotent. */
  function detach(conn: Connection): void {
    if (conn.detached) return;
    conn.detached = true;
    conn.state = "closed";
    clearTimeout(conn.helloTimer);
    clearTimeout(conn.sweepTimer);
    for (const topic of [...conn.subscriptions.keys()]) removeSubscription(conn, topic);
    if (conn.userId !== "") unindex(byUser, conn.userId, conn);
    if (conn.sessionId !== "") unindex(bySession, conn.sessionId, conn);
  }

  /** Closes a connection with a code of §7. Nothing is delivered afterwards. */
  function end(conn: Connection, code: number, reason: string): void {
    if (conn.detached) return;
    detach(conn);
    conn.closeCode = code;
    try {
      conn.socket.close(code, reason);
    } catch {
      conn.socket.terminate();
    }
    // A peer that never answers the close frame is cut off.
    setTimeout(() => {
      if (conn.socket.readyState !== conn.socket.CLOSED) conn.socket.terminate();
    }, 2000).unref();
  }

  // ---- revocation (§9) ------------------------------------------------------------

  function revoke(
    conn: Connection,
    topic: string,
    reason: SubscriptionRevokedReason,
    source: "push" | "sweep",
  ): void {
    if (!removeSubscription(conn, topic)) return;
    send(conn, "subscription.revoked", { topic, reason });
    metrics.revocationApplied(source);
    conn.log.info({ topic, reason, source }, "subscription revoked");
  }

  function endSession(conn: Connection, reason: SessionExpiredReason): void {
    if (conn.authenticated) {
      send(conn, "session.expired", { reason }, { topic: TOPICS.user(conn.userId) });
    }
    conn.log.info({ reason }, "session ended");
    end(conn, CLOSE_CODES.sessionEnded, "session ended");
  }

  /** Drops every subscription of `conn` that belongs to the workspace. */
  function revokeWorkspace(
    conn: Connection,
    workspaceId: string,
    reason: SubscriptionRevokedReason,
  ): void {
    if (!conn.workspaceRefs.has(workspaceId)) return;
    for (const sub of [...conn.subscriptions.values()]) {
      if (sub.workspaceId === workspaceId) revoke(conn, sub.topic, reason, "push");
    }
  }

  function onControl(raw: string): void {
    let t: unknown;
    let d: unknown;
    try {
      ({ t, d } = JSON.parse(raw) as { t?: unknown; d?: unknown });
    } catch {
      logger.warn("malformed control event dropped");
      return;
    }
    // Control events of later milestones (documents) are not for the gateway yet.
    if (typeof t !== "string" || !Object.hasOwn(controlEventPayloads, t)) return;
    const type = t as keyof typeof controlEventPayloads;
    const parsed = controlEventPayloads[type].safeParse(d);
    if (!parsed.success) {
      logger.warn({ event: type }, "invalid control event dropped");
      return;
    }
    const data = parsed.data as {
      sessionId?: string;
      workspaceId?: string;
      conversationId?: string;
      userId?: string;
      reason?: "revoked" | "password_changed";
    };
    const ofUser = (): Connection[] => [...(byUser.get(data.userId ?? "") ?? [])];
    switch (type) {
      case "session.revoked":
        for (const conn of [...(bySession.get(data.sessionId ?? "") ?? [])]) {
          metrics.revocationApplied("push");
          endSession(conn, data.reason ?? "revoked");
        }
        return;
      case "workspace.access_revoked":
        for (const conn of ofUser()) {
          revokeWorkspace(conn, data.workspaceId ?? "", "workspace_access_revoked");
        }
        return;
      case "workspace.revoked_all":
        for (const conn of [...connections]) {
          revokeWorkspace(conn, data.workspaceId ?? "", "workspace_deleted");
        }
        return;
      case "workspace.role_changed":
        // Re-authorize from PostgreSQL; what now fails is revoked.
        for (const conn of ofUser()) {
          if (conn.workspaceRefs.has(data.workspaceId ?? "")) void sweep(conn, "push");
        }
        return;
      case "conversation.access_revoked":
        for (const conn of ofUser()) {
          revoke(
            conn,
            TOPICS.conversation(data.conversationId ?? ""),
            "membership_removed",
            "push",
          );
        }
        return;
      case "conversation.revoked_all": {
        const topic = TOPICS.conversation(data.conversationId ?? "");
        for (const conn of [...(topics.get(topic) ?? [])]) {
          revoke(conn, topic, "conversation_deleted", "push");
        }
        return;
      }
    }
  }

  // ---- fan-out ----------------------------------------------------------------------

  /**
   * One message from Redis to every local subscriber of its topic,
   * unchanged. Runs synchronously per message, so every socket sees a
   * conversation's events in the order Redis delivered them. The only check
   * is local subscription state, which revocation keeps correct (§9).
   */
  function onRedisMessage(channel: string, raw: string): void {
    if (channel === REDIS_CHANNELS.control) {
      onControl(raw);
      return;
    }
    const topic = topicOfChannel(channel);
    const subscribers = topic === null ? undefined : topics.get(topic);
    if (topic === null || subscribers === undefined) return;
    let seq: number | undefined;
    let t: unknown;
    let d: unknown;
    if (!topic.startsWith("user:")) {
      try {
        const envelope = JSON.parse(raw) as { seq?: unknown; t?: unknown; d?: unknown };
        if (typeof envelope.seq === "number") seq = envelope.seq;
        ({ t, d } = envelope);
      } catch {
        logger.warn("malformed event dropped");
        return;
      }
    }
    let delivered = 0;
    for (const conn of [...subscribers]) {
      const sub = conn.subscriptions.get(topic);
      if (sub === undefined) continue;
      if (sub.kind === "workspace" && sub.restricted && !visibleToRestricted(conn.userId, t, d)) {
        continue;
      }
      if (!deliver(conn, raw)) continue;
      delivered += 1;
      if (seq !== undefined && seq > sub.delivered) sub.delivered = seq;
    }
    metrics.eventsDelivered(delivered);
  }

  /** Tells the client the conversation's head moved past what it was sent. */
  function hint(conn: Connection, sub: Subscription, head: number): void {
    if (head <= sub.delivered) return;
    sub.delivered = head;
    send(
      conn,
      "conversation.head",
      { conversationId: sub.id, lastSequence: head },
      { topic: sub.topic },
    );
    metrics.headHintSent();
  }

  // ---- revalidation sweep (§9) ------------------------------------------------------------

  async function sweep(conn: Connection, source: "push" | "sweep"): Promise<void> {
    if (!conn.isOpen()) return;
    if (conn.sweeping) {
      // The one in flight may have read before the change that asked for this.
      conn.resweep = true;
      return;
    }
    conn.sweeping = true;
    const started = performance.now();
    try {
      const subs = [...conn.subscriptions.values()];
      const result = await revalidate(db, {
        userId: conn.userId,
        sessionId: conn.sessionId,
        workspaceIds: subs.filter((sub) => sub.kind === "workspace").map((sub) => sub.id),
        conversationIds: subs.filter((sub) => sub.kind === "conversation").map((sub) => sub.id),
      });
      if (!conn.isOpen()) return;
      if (result.session === null || result.session.userId !== conn.userId) {
        metrics.revocationApplied(source);
        endSession(conn, "revoked");
        return;
      }
      if (result.session.expiresAt.getTime() <= Date.now()) {
        endSession(conn, "expired");
        return;
      }
      conn.sessionExpiresAt = result.session.expiresAt;
      for (const sub of subs) {
        // Unsubscribed (or replaced) while the queries ran.
        if (conn.subscriptions.get(sub.topic) !== sub) continue;
        if (sub.kind === "workspace") {
          const check = result.workspaces.get(sub.id);
          if (check?.decision.allowed === true) sub.restricted = check.restricted;
          else revoke(conn, sub.topic, "workspace_access_revoked", source);
        } else if (sub.kind === "conversation") {
          const check = result.conversations.get(sub.id);
          if (check?.decision.allowed === true) hint(conn, sub, check.lastSequence);
          else revoke(conn, sub.topic, "membership_removed", source);
        }
      }
      metrics.sweepCompleted(performance.now() - started);
    } catch (error) {
      // PostgreSQL is unreachable: nothing can be decided; the next sweep retries.
      conn.log.warn({ err: error }, "revalidation failed");
    } finally {
      conn.sweeping = false;
      if (conn.resweep) {
        conn.resweep = false;
        void sweep(conn, source);
      }
    }
  }

  /** After `delayMs`, or at the session's expiry if that is sooner; then every interval. */
  function scheduleSweep(conn: Connection, delayMs: number): void {
    const untilExpiry = conn.sessionExpiresAt.getTime() - Date.now() + 100;
    conn.sweepTimer = setTimeout(
      () => {
        void sweep(conn, "sweep").then(() => {
          if (conn.isOpen()) scheduleSweep(conn, options.sweepIntervalMs);
        });
      },
      Math.max(100, Math.min(delayMs, untilExpiry)),
    );
    conn.sweepTimer.unref();
  }

  async function sweepAll(): Promise<void> {
    const pending = [...connections].filter((conn) => conn.isOpen());
    const worker = async (): Promise<void> => {
      for (let conn = pending.pop(); conn !== undefined; conn = pending.pop()) {
        await sweep(conn, "sweep");
      }
    };
    await Promise.all(Array.from({ length: SWEEP_ALL_CONCURRENCY }, worker));
  }

  // ---- handshake (§3) -------------------------------------------------------------------------

  async function hello(conn: Connection, parsed: unknown): Promise<void> {
    clearTimeout(conn.helloTimer);
    conn.state = "authenticating";
    const envelope = clientEnvelopeSchema.safeParse(parsed);
    const payload =
      envelope.success && envelope.data.t === "hello"
        ? clientEventPayloads.hello.safeParse(envelope.data.d)
        : undefined;
    if (!envelope.success || payload === undefined || !payload.success) {
      end(conn, CLOSE_CODES.helloTimeout, "hello expected");
      return;
    }
    const offered = payload.data.protocolVersions;
    const version = [...SUPPORTED_PROTOCOL_VERSIONS]
      .sort((a, b) => b - a)
      .find((candidate) => offered.includes(candidate));
    if (version === undefined) {
      sendError(conn, "UNSUPPORTED_VERSION", "No common protocol version.", {
        re: envelope.data.id,
      });
      end(conn, CLOSE_CODES.unsupportedVersion, "unsupported protocol version");
      return;
    }
    conn.protocolVersion = version;

    let record;
    try {
      record = await redeemTicket(redis, payload.data.ticket);
    } catch (error) {
      conn.log.warn({ err: error }, "ticket store unavailable");
      end(conn, CLOSE_CODES.serverError, "unavailable");
      return;
    }
    if (record === null || record.audience !== "gateway") {
      conn.log.warn({ securityEvent: "ticket_rejected" }, "security event");
      end(conn, CLOSE_CODES.ticketInvalid, "ticket invalid");
      return;
    }
    if (conn.state !== "authenticating") return;
    // Indexed by session before the session row is read, so a revocation
    // published from now on finds this connection.
    conn.sessionId = record.sessionId;
    index(bySession, conn.sessionId, conn);

    let session;
    try {
      session = await getSessionState(db, record.sessionId);
    } catch (error) {
      conn.log.warn({ err: error }, "session lookup failed");
      end(conn, CLOSE_CODES.serverError, "unavailable");
      return;
    }
    if (conn.state !== "authenticating") return;
    if (
      session === null ||
      session.userId !== record.userId ||
      session.expiresAt.getTime() <= Date.now()
    ) {
      end(conn, CLOSE_CODES.sessionEnded, "session ended");
      return;
    }
    if (draining) {
      end(conn, CLOSE_CODES.goingAway, "server going away");
      return;
    }
    conn.userId = session.userId;
    conn.sessionExpiresAt = session.expiresAt;
    conn.log = conn.log.child({ userId: conn.userId });

    // §11: at most 10 connections per user; the oldest gives way.
    for (;;) {
      const mine = byUser.get(conn.userId);
      if (mine === undefined || mine.size < GATEWAY_LIMITS.maxConnectionsPerUser) break;
      const oldest = mine.values().next().value;
      if (oldest === undefined) break;
      end(oldest, CLOSE_CODES.tooManyConnections, "too many connections");
    }
    index(byUser, conn.userId, conn);

    const userTopic = { kind: "user" as const, id: conn.userId, topic: TOPICS.user(conn.userId) };
    try {
      await subscriber.acquire(channelOf(userTopic));
    } catch (error) {
      conn.log.warn({ err: error }, "redis subscriber unavailable");
      end(conn, CLOSE_CODES.serverError, "unavailable");
      return;
    }
    if (conn.state !== "authenticating") {
      subscriber.release(channelOf(userTopic));
      return;
    }
    addSubscription(conn, { ...userTopic, workspaceId: null, restricted: false, delivered: 0 });
    conn.state = "open";
    conn.authenticated = true;
    metrics.connectionOpened();
    send(conn, "welcome", {
      protocolVersion: version,
      connectionId: conn.id,
      userId: conn.userId,
      heartbeatIntervalMs: GATEWAY_LIMITS.heartbeatIntervalMs,
      idleTimeoutMs: options.idleTimeoutMs,
      sessionExpiresAt: conn.sessionExpiresAt.toISOString(),
      limits: {
        maxFrameBytes: GATEWAY_LIMITS.maxFrameBytes,
        maxSubscriptions: GATEWAY_LIMITS.maxSubscriptions,
      },
    });
    // Staggered, so that connections made together are not swept together.
    scheduleSweep(conn, Math.floor(Math.random() * options.sweepIntervalMs));
    conn.log.info({ client: payload.data.client }, "connection opened");
  }

  // ---- subscribe and unsubscribe (§5, §9) ---------------------------------------------------------

  async function check(topicList: readonly ParsedTopic[], userId: string): Promise<Checks> {
    const ids = (kind: ParsedTopic["kind"]) =>
      topicList.filter((topic) => topic.kind === kind).map((topic) => topic.id);
    const workspaceIds = ids("workspace");
    const conversationIds = ids("conversation");
    const [workspaces, conversations] = await Promise.all([
      workspaceIds.length === 0
        ? new Map<string, WorkspaceSubscriptionCheck>()
        : checkWorkspaceSubscriptions(db, { userId }, workspaceIds),
      conversationIds.length === 0
        ? new Map<string, ConversationSubscriptionCheck>()
        : checkConversationSubscriptions(db, { userId }, conversationIds),
    ]);
    return { workspaces, conversations };
  }

  function allowed(checks: Checks, topic: ParsedTopic): boolean {
    const found =
      topic.kind === "workspace"
        ? checks.workspaces.get(topic.id)
        : checks.conversations.get(topic.id);
    return found?.decision.allowed === true;
  }

  async function subscribe(conn: Connection, re: string, names: readonly string[]): Promise<void> {
    // The schema has already rejected anything that is not a topic name.
    const requested = names.map((name) => parseTopic(name) as ParsedTopic);
    const unique = [...new Map(requested.map((topic) => [topic.topic, topic])).values()].filter(
      (topic) => topic.kind !== "user",
    );
    const fresh = unique.filter((topic) => !conn.subscriptions.has(topic.topic));
    // The automatic user topic does not count towards the limit.
    if (conn.subscriptions.size - 1 + fresh.length > GATEWAY_LIMITS.maxSubscriptions) {
      sendError(conn, "LIMIT_REACHED", "Too many subscriptions on this connection.", { re });
      return;
    }

    // 1. Authorize every topic, held ones included, from PostgreSQL.
    let first: Checks;
    try {
      first = await check(unique, conn.userId);
    } catch (error) {
      conn.log.warn({ err: error }, "subscribe: authorization failed to run");
      sendError(conn, "INTERNAL", "Something went wrong.", { re });
      return;
    }
    if (!conn.isOpen()) return;

    // 2. Subscribe at Redis for what is allowed and new, then record it.
    const toAdd = fresh.filter((topic) => allowed(first, topic));
    const settled = await Promise.allSettled(
      toAdd.map((topic) => subscriber.acquire(channelOf(topic))),
    );
    const failed = settled.some((result) => result.status === "rejected");
    if (failed || !conn.isOpen()) {
      settled.forEach((result, position) => {
        const topic = toAdd[position];
        if (result.status === "fulfilled" && topic !== undefined) {
          subscriber.release(channelOf(topic));
        }
      });
      if (failed && conn.isOpen()) sendError(conn, "INTERNAL", "Something went wrong.", { re });
      return;
    }
    for (const topic of toAdd) {
      // Raced by a concurrent frame for the same topic: keep one reference.
      if (conn.subscriptions.has(topic.topic)) {
        subscriber.release(channelOf(topic));
        continue;
      }
      addSubscription(conn, {
        ...topic,
        workspaceId:
          topic.kind === "workspace"
            ? topic.id
            : (first.conversations.get(topic.id)?.workspaceId ?? null),
        restricted: first.workspaces.get(topic.id)?.restricted ?? false,
        delivered: 0,
      });
    }
    // A held topic that no longer passes is revoked, as the sweep would.
    for (const topic of unique) {
      if (fresh.includes(topic)) continue;
      const sub = conn.subscriptions.get(topic.topic);
      if (sub === undefined) continue;
      if (!allowed(first, topic)) {
        revoke(
          conn,
          topic.topic,
          topic.kind === "workspace" ? "workspace_access_revoked" : "membership_removed",
          "sweep",
        );
      } else if (topic.kind === "workspace") {
        sub.restricted = first.workspaces.get(topic.id)?.restricted ?? false;
      }
    }

    // 3. Read again now that the new subscriptions are live. A change
    //    committed before this read is seen here; one committed after it is
    //    published after the subscription existed. Either way nothing is
    //    missed: no revocation, and no message between the head reported in
    //    the ack and the first event delivered.
    let second: Checks = { workspaces: new Map(), conversations: new Map() };
    if (toAdd.length > 0) {
      try {
        second = await check(toAdd, conn.userId);
      } catch (error) {
        conn.log.warn({ err: error }, "subscribe: confirmation failed to run");
        for (const topic of toAdd) removeSubscription(conn, topic.topic);
        if (conn.isOpen()) sendError(conn, "INTERNAL", "Something went wrong.", { re });
        return;
      }
      if (!conn.isOpen()) return;
      for (const topic of toAdd) {
        if (!allowed(second, topic)) removeSubscription(conn, topic.topic);
      }
    }

    const headOf = (id: string): number =>
      (second.conversations.get(id) ?? first.conversations.get(id))?.lastSequence ?? 0;
    let denied = 0;
    const results: SubscribeResult[] = requested.map((topic) => {
      const ok =
        topic.kind === "user" ? topic.id === conn.userId : conn.subscriptions.has(topic.topic);
      if (!ok) {
        denied += 1;
        return { topic: topic.topic, ok: false, code: "NOT_FOUND" };
      }
      return topic.kind === "conversation"
        ? { topic: topic.topic, ok: true, lastSequence: headOf(topic.id) }
        : { topic: topic.topic, ok: true };
    });
    if (denied > 0) {
      conn.log.warn({ securityEvent: "subscription_denied", denied }, "security event");
    }
    send(conn, "ack", { results }, { re });
    for (const topic of unique) {
      const sub = conn.subscriptions.get(topic.topic);
      if (sub !== undefined && sub.kind === "conversation") hint(conn, sub, headOf(topic.id));
    }
  }

  function unsubscribe(conn: Connection, re: string, names: readonly string[]): void {
    for (const name of names) {
      const topic = parseTopic(name);
      // Unknown topics are ignored; the user topic lives as long as the connection.
      if (topic !== null && topic.kind !== "user") removeSubscription(conn, topic.topic);
    }
    send(conn, "ack", {}, { re });
  }

  // ---- frames (§4, §5, §7) ---------------------------------------------------------------------

  function invalidFrame(conn: Connection, message: string, re?: string): void {
    sendError(conn, "INVALID_FRAME", message, { re });
    if (conn.invalidStrikes.strike(Date.now())) {
      end(conn, CLOSE_CODES.protocolError, "protocol error");
    }
  }

  async function dispatch(conn: Connection, envelope: ClientEnvelope): Promise<void> {
    const { t, id, d } = envelope;
    if (envelope.v !== conn.protocolVersion) {
      invalidFrame(conn, "Unexpected protocol version.", id);
      return;
    }
    if (!isClientEventType(t)) {
      sendError(conn, "UNKNOWN_EVENT", "Unknown event type.", { re: id });
      return;
    }
    switch (t) {
      case "hello":
        invalidFrame(conn, "hello is allowed once, as the first frame.", id);
        return;
      case "ping": {
        if (!clientEventPayloads.ping.safeParse(d).success) {
          invalidFrame(conn, "The payload is invalid.", id);
          return;
        }
        send(conn, "pong", {}, { re: id });
        return;
      }
      case "subscribe": {
        const payload = clientEventPayloads.subscribe.safeParse(d);
        if (!payload.success) {
          invalidFrame(conn, "The payload is invalid.", id);
          return;
        }
        await subscribe(conn, id, payload.data.topics);
        return;
      }
      case "unsubscribe": {
        const payload = clientEventPayloads.unsubscribe.safeParse(d);
        if (!payload.success) {
          invalidFrame(conn, "The payload is invalid.", id);
          return;
        }
        unsubscribe(conn, id, payload.data.topics);
        return;
      }
    }
  }

  async function handle(conn: Connection, text: string): Promise<void> {
    if (conn.state === "closed") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      if (conn.state === "awaiting_hello") {
        clearTimeout(conn.helloTimer);
        end(conn, CLOSE_CODES.helloTimeout, "hello expected");
      } else {
        invalidFrame(conn, "The frame is not valid JSON.");
      }
      return;
    }
    if (conn.state === "awaiting_hello") {
      await hello(conn, parsed);
      return;
    }
    if (!conn.isOpen()) return;
    const envelope = clientEnvelopeSchema.safeParse(parsed);
    if (!envelope.success) {
      invalidFrame(conn, "The frame does not match the envelope.", frameIdOf(parsed));
      return;
    }
    await dispatch(conn, envelope.data);
  }

  function onFrame(conn: Connection, data: RawData, isBinary: boolean): void {
    if (conn.state === "closed") return;
    const now = Date.now();
    conn.lastFrameAt = now;
    if (isBinary) {
      end(conn, CLOSE_CODES.protocolError, "binary frames are not supported");
      return;
    }
    // §11: 30 frames per 10 s. A refused frame is not parsed at all.
    if (conn.state !== "awaiting_hello") {
      const taken = conn.bucket.take(now);
      if (!taken.allowed) {
        if (conn.rateStrikes.strike(now)) {
          conn.log.warn({ securityEvent: "rate_limited" }, "security event");
          end(conn, CLOSE_CODES.rateLimitAbuse, "rate limit");
          return;
        }
        if (conn.isOpen()) {
          sendError(conn, "RATE_LIMITED", "Too many frames. Slow down.", {
            retryAfterMs: taken.retryAfterMs,
          });
        }
        return;
      }
    }
    const text = textOf(data);
    conn.queue = conn.queue
      .then(() => handle(conn, text))
      .catch((error: unknown) => {
        conn.log.error({ err: error }, "frame handler failed");
        if (conn.isOpen()) sendError(conn, "INTERNAL", "Something went wrong.");
      });
  }

  // ---- sockets ----------------------------------------------------------------------------------

  function accept(socket: WebSocket, ip: string): void {
    const conn = new Connection(socket, ip, logger, Date.now());
    connections.add(conn);
    // `ws` refuses a frame over `maxPayload` before reading its body and
    // closes with 1009. The protocol's code for that is 4009 (§7).
    const close = socket.close.bind(socket);
    socket.close = (code?: number, data?: string | Buffer): void => {
      if (code === 1009) {
        conn.closeCode = CLOSE_CODES.frameTooLarge;
        detach(conn);
        close(CLOSE_CODES.frameTooLarge, "frame too large");
        return;
      }
      close(code, data);
    };
    conn.helloTimer = setTimeout(
      () => end(conn, CLOSE_CODES.helloTimeout, "hello not received"),
      GATEWAY_LIMITS.helloTimeoutMs,
    );
    socket.on("message", (data, isBinary) => onFrame(conn, data, isBinary));
    socket.on("pong", () => {
      conn.missedPongs = 0;
    });
    socket.on("error", (error) => conn.log.debug({ err: error }, "socket error"));
    socket.on("close", (code) => {
      detach(conn);
      connections.delete(conn);
      const closedWith = conn.closeCode ?? code;
      metrics.connectionClosed(closedWith, conn.authenticated);
      conn.log.info({ code: closedWith }, "connection closed");
    });
  }

  // ---- heartbeat (§8) ------------------------------------------------------------------------------

  const idleTimer = setInterval(
    () => {
      const now = Date.now();
      for (const conn of [...connections]) {
        if (conn.isOpen() && now - conn.lastFrameAt > options.idleTimeoutMs) {
          end(conn, CLOSE_CODES.heartbeatTimeout, "heartbeat timeout");
        }
      }
    },
    Math.max(50, Math.min(5000, Math.floor(options.idleTimeoutMs / 4))),
  );
  idleTimer.unref();

  // Protocol-level ping: a half-open TCP connection never answers.
  const pingTimer = setInterval(() => {
    for (const conn of [...connections]) {
      if (conn.socket.readyState !== conn.socket.OPEN) continue;
      if (conn.missedPongs >= 2) {
        conn.log.info("socket terminated: two protocol pings unanswered");
        conn.closeCode = 1006;
        detach(conn);
        conn.socket.terminate();
        continue;
      }
      conn.missedPongs += 1;
      conn.socket.ping();
    }
  }, options.pingIntervalMs);
  pingTimer.unref();

  // ---- drain (§8) -------------------------------------------------------------------------------------

  async function waitUntilEmpty(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (connections.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function drain(): Promise<void> {
    draining = true;
    const open = [...connections].filter((conn) => conn.isOpen());
    logger.info({ connections: open.length }, "draining");
    for (const conn of open) {
      send(conn, "server.draining", { reconnectAfterMs: GATEWAY_LIMITS.reconnectAfterMs });
    }
    // Clients leave by themselves during the wait; whoever is left is closed.
    await waitUntilEmpty(options.drainWaitMs);
    for (const conn of [...connections]) end(conn, CLOSE_CODES.goingAway, "server going away");
    await waitUntilEmpty(1000);
    for (const conn of [...connections]) conn.socket.terminate();
    clearInterval(idleTimer);
    clearInterval(pingTimer);
    await subscriber.close();
  }

  return {
    accept,
    isDraining: () => draining,
    subscriberReady: () => subscriber.isReady(),
    redisChannels: () => subscriber.channelCount(),
    drain,
  };
}
