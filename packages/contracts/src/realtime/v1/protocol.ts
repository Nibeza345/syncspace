import { z } from "zod";
import { dataEnvelope } from "../../envelope.js";
import { PROTOCOL_VERSION } from "./events.js";

/**
 * Realtime protocol v1, the gateway's side (REALTIME_PROTOCOL.md §2–§11):
 * connection tickets, the client → server frames, the control events the
 * gateway itself originates, limits, error codes and close codes. The
 * events `web` publishes are in `events.ts`.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = [PROTOCOL_VERSION] as const;

/** §11 limits and §8 timings. The gateway advertises some of them in `welcome`. */
export const GATEWAY_LIMITS = {
  maxFrameBytes: 16 * 1024,
  maxTopicsPerSubscribe: 200,
  maxSubscriptions: 500,
  maxConnectionsPerUser: 10,
  upgradesPerMinutePerIp: 20,
  helloTimeoutMs: 5000,
  heartbeatIntervalMs: 25_000,
  idleTimeoutMs: 60_000,
  /** WebSocket protocol-level ping; a socket that misses two pongs is terminated. */
  protocolPingIntervalMs: 30_000,
  /** Client frames: a token bucket of 30, refilled over 10 s. */
  framesPerWindow: 30,
  frameWindowMs: 10_000,
  /** Rate-limit violations, and invalid frames, tolerated per 60 s before a close. */
  strikesToClose: 3,
  strikeWindowMs: 60_000,
  sendBufferBytes: 1024 * 1024,
  sweepIntervalMs: 60_000,
  drainWaitMs: 10_000,
  reconnectAfterMs: 1500,
} as const;

/** §7 close codes. */
export const CLOSE_CODES = {
  normal: 1000,
  goingAway: 1001,
  serverError: 1011,
  protocolError: 4000,
  ticketInvalid: 4001,
  helloTimeout: 4002,
  sessionEnded: 4003,
  heartbeatTimeout: 4004,
  unsupportedVersion: 4005,
  rateLimitAbuse: 4008,
  frameTooLarge: 4009,
  tooManyConnections: 4011,
} as const;

export type CloseCode = (typeof CLOSE_CODES)[keyof typeof CLOSE_CODES];

/** §7 error codes of the `error` event. */
export const GATEWAY_ERROR_CODES = [
  "INVALID_FRAME",
  "UNKNOWN_EVENT",
  "UNSUPPORTED_VERSION",
  "NOT_FOUND",
  "FORBIDDEN",
  "NOT_SUBSCRIBED",
  "LIMIT_REACHED",
  "RATE_LIMITED",
  "INTERNAL",
] as const;

export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[number];

// ---- §2 tickets ---------------------------------------------------------------

export const TICKET = {
  bytes: 32,
  ttlSeconds: 30,
  /** Redis key: this prefix plus the SHA-256 (hex) of the ticket. */
  keyPrefix: "rt:ticket:",
} as const;

export const ticketAudienceSchema = z.enum(["gateway", "collab"]);
export type TicketAudience = z.infer<typeof ticketAudienceSchema>;

/**
 * `POST /realtime/tickets` (API.md §4.9). Only the `gateway` audience exists
 * until the collaboration server does (M4); `collab` is refused with 422.
 */
export const ticketRequestSchema = z.strictObject({ audience: z.literal("gateway") });

export const ticketSchema = z.strictObject({
  /** 32 random bytes, base64url. */
  ticket: z.string().length(43),
  expiresAt: z.iso.datetime(),
  url: z.string().min(1),
});

export const ticketResponseSchema = dataEnvelope(ticketSchema);

/** What Redis holds under the ticket's hash. Never the ticket itself. */
export const ticketRecordSchema = z.strictObject({
  userId: z.uuid(),
  sessionId: z.uuid(),
  audience: ticketAudienceSchema,
  documentId: z.uuid().optional(),
  issuedAt: z.iso.datetime(),
});

export type TicketRecord = z.infer<typeof ticketRecordSchema>;

// ---- §1 topics ----------------------------------------------------------------

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TOPIC_PATTERN = new RegExp(`^(workspace|conversation|user):(${UUID})$`);

export type TopicKind = "workspace" | "conversation" | "user";

export interface ParsedTopic {
  kind: TopicKind;
  id: string;
  /** The canonical (lowercase) topic name. */
  topic: string;
}

/** A well-formed topic name, or `null`. IDs are compared in lowercase. */
export function parseTopic(value: string): ParsedTopic | null {
  const match = TOPIC_PATTERN.exec(value.toLowerCase());
  if (match === null) return null;
  const kind = match[1] as TopicKind;
  const id = match[2] as string;
  return { kind, id, topic: `${kind}:${id}` };
}

const topicSchema = z
  .string()
  .max(64)
  .refine((value) => parseTopic(value) !== null, { message: "Not a topic name." });

// ---- §4, §5 client → server -----------------------------------------------------

/** The client envelope. `t` and `d` are checked per event afterwards. */
export const clientEnvelopeSchema = z.strictObject({
  v: z.number().int().min(1),
  t: z.string().min(1).max(64),
  id: z.uuid(),
  d: z.record(z.string(), z.unknown()),
});

export type ClientEnvelope = z.infer<typeof clientEnvelopeSchema>;

/**
 * The client events the gateway accepts. `typing.start`, `typing.stop` and
 * `presence.set` arrive with M5; until then they are unknown events.
 */
export const clientEventPayloads = {
  hello: z.strictObject({
    ticket: z.string().min(1).max(128),
    protocolVersions: z.array(z.number().int().min(1)).min(1).max(16),
    clientId: z.uuid(),
    client: z.string().max(64).optional(),
  }),
  subscribe: z.strictObject({
    topics: z.array(topicSchema).min(1).max(GATEWAY_LIMITS.maxTopicsPerSubscribe),
  }),
  unsubscribe: z.strictObject({
    // Unknown and malformed names are ignored, so only the size is checked.
    topics: z.array(z.string().max(64)).min(1).max(GATEWAY_LIMITS.maxTopicsPerSubscribe),
  }),
  ping: z.strictObject({}),
} as const;

export type ClientEventType = keyof typeof clientEventPayloads;

export function isClientEventType(value: string): value is ClientEventType {
  return Object.hasOwn(clientEventPayloads, value);
}

// ---- §6.1 control events the gateway originates -----------------------------------

export const subscribeResultSchema = z.union([
  z.strictObject({
    topic: z.string(),
    ok: z.literal(true),
    lastSequence: z.number().int().min(0).optional(),
  }),
  z.strictObject({ topic: z.string(), ok: z.literal(false), code: z.literal("NOT_FOUND") }),
]);

export type SubscribeResult = z.infer<typeof subscribeResultSchema>;

export const subscriptionRevokedReasonSchema = z.enum([
  "membership_removed",
  "workspace_access_revoked",
  "conversation_deleted",
  "workspace_deleted",
]);

export type SubscriptionRevokedReason = z.infer<typeof subscriptionRevokedReasonSchema>;

export const sessionExpiredReasonSchema = z.enum(["revoked", "expired", "password_changed"]);
export type SessionExpiredReason = z.infer<typeof sessionExpiredReasonSchema>;

export const gatewayEventPayloads = {
  welcome: z.strictObject({
    protocolVersion: z.number().int(),
    connectionId: z.uuid(),
    userId: z.uuid(),
    heartbeatIntervalMs: z.number().int(),
    idleTimeoutMs: z.number().int(),
    sessionExpiresAt: z.iso.datetime(),
    limits: z.strictObject({
      maxFrameBytes: z.number().int(),
      maxSubscriptions: z.number().int(),
    }),
  }),
  /** `{}` for `unsubscribe`; `{ results }` for `subscribe`. */
  ack: z.strictObject({ results: z.array(subscribeResultSchema).optional() }),
  error: z.strictObject({
    code: z.enum(GATEWAY_ERROR_CODES),
    message: z.string().min(1),
    retryable: z.boolean(),
    retryAfterMs: z.number().int().min(0).optional(),
  }),
  pong: z.strictObject({}),
  "subscription.revoked": z.strictObject({
    topic: z.string(),
    reason: subscriptionRevokedReasonSchema,
  }),
  "server.draining": z.strictObject({ reconnectAfterMs: z.number().int().min(0) }),
  /** §6.4, on the user topic, immediately before close `4003`. */
  "session.expired": z.strictObject({ reason: sessionExpiredReasonSchema }),
  /**
   * §6.2, on the conversation topic: the conversation's head in the database
   * is ahead of what this connection was sent. The client resyncs over HTTP.
   */
  "conversation.head": z.strictObject({
    conversationId: z.uuid(),
    lastSequence: z.number().int().min(1),
  }),
} as const;

export type GatewayEventType = keyof typeof gatewayEventPayloads;
export type WelcomePayload = z.infer<(typeof gatewayEventPayloads)["welcome"]>;
