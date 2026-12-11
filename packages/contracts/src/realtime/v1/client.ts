import { z } from "zod";
import {
  conversationEventPayloads,
  PROTOCOL_VERSION,
  SEQUENCED_EVENTS,
  userEventPayloads,
  workspaceEventPayloads,
} from "./events.js";
import { gatewayEventPayloads } from "./protocol.js";

/**
 * Realtime protocol v1 as a CLIENT reads it (REALTIME_PROTOCOL.md §4, §15).
 *
 * The gateway validates what it sends with the strict schemas of
 * `protocol.ts` and `events.ts`. A client must be more tolerant: §4 says it
 * silently ignores an unknown `t` and unknown properties, so that the
 * compatible changes of §15 (new events, new optional properties) do not
 * break a client that is one release behind. `parseServerEvent` therefore
 * accepts extra properties everywhere, returns `null` for a frame it does
 * not understand, and gives a typed event for one it does.
 */

/** Accepts unknown properties: the same fields as the strict schema. */
const loose = <S extends z.ZodRawShape>(schema: z.ZodObject<S>) => z.object(schema.shape);

const welcomeShape = gatewayEventPayloads.welcome.shape;
const looseSubscribeResult = z.union([
  z.object({
    topic: z.string(),
    ok: z.literal(true),
    lastSequence: z.number().int().min(0).optional(),
  }),
  z.object({ topic: z.string(), ok: z.literal(false), code: z.string() }),
]);

/** Every server → client event a v1 client understands, by `t`. */
export const serverEventPayloads = {
  ...conversationEventPayloads,
  ...workspaceEventPayloads,
  ...userEventPayloads,
  welcome: z.object({ ...welcomeShape, limits: loose(welcomeShape.limits) }),
  ack: z.object({ results: z.array(looseSubscribeResult).optional() }),
  error: z.object({
    // New error codes are a compatible change (§15): any string is read.
    code: z.string().min(1),
    message: z.string(),
    retryable: z.boolean(),
    retryAfterMs: z.number().int().min(0).optional(),
  }),
  pong: z.object({}),
  "subscription.revoked": z.object({
    topic: z.string(),
    // New reasons are a compatible change: any string is read.
    reason: z.string(),
  }),
  "server.draining": loose(gatewayEventPayloads["server.draining"]),
  "session.expired": z.object({ reason: z.string() }),
  "conversation.head": loose(gatewayEventPayloads["conversation.head"]),
} as const;

export type ServerEventType = keyof typeof serverEventPayloads;

interface ServerEventBase {
  /** Server time of emission. */
  ts: string;
  /** On `ack`, `error` and `pong`: the client frame this answers. */
  re?: string;
  topic?: string;
  /** On the durable conversation events. */
  seq?: number;
}

export type ServerEventOf<T extends ServerEventType> = ServerEventBase & {
  t: T;
  d: z.output<(typeof serverEventPayloads)[T]>;
};

/** A parsed server frame, discriminated by `t`. */
export type ServerEvent = { [T in ServerEventType]: ServerEventOf<T> }[ServerEventType];

export type ClientSubscribeResult = z.output<typeof looseSubscribeResult>;

const looseEnvelope = z.object({
  v: z.literal(PROTOCOL_VERSION),
  t: z.string().min(1),
  ts: z.string(),
  re: z.string().optional(),
  topic: z.string().optional(),
  seq: z.number().int().min(1).optional(),
  d: z.record(z.string(), z.unknown()),
});

function isServerEventType(value: string): value is ServerEventType {
  return Object.hasOwn(serverEventPayloads, value);
}

const sequenced: readonly string[] = SEQUENCED_EVENTS;

/**
 * Reads one decoded frame. `null` means "ignore it": not an envelope of this
 * protocol version, an event type this client does not know, a payload that
 * does not fit, or a durable message event without its `seq`.
 */
export function parseServerEvent(value: unknown): ServerEvent | null {
  const envelope = looseEnvelope.safeParse(value);
  if (!envelope.success) return null;
  const { t, ts, re, topic, seq, d } = envelope.data;
  if (!isServerEventType(t)) return null;
  const payload = serverEventPayloads[t].safeParse(d);
  if (!payload.success) return null;
  if (sequenced.includes(t) && seq === undefined) return null;
  return {
    t,
    ts,
    d: payload.data,
    ...(re === undefined ? {} : { re }),
    ...(topic === undefined ? {} : { topic }),
    ...(seq === undefined ? {} : { seq }),
  } as ServerEvent;
}
