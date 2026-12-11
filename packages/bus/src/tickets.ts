import { createHash, randomBytes } from "node:crypto";
import { TICKET, type TicketRecord, ticketRecordSchema } from "@syncspace/contracts";
import type { RedisClient } from "./index.js";

/**
 * Realtime connection tickets (REALTIME_PROTOCOL §2, ADR 0008): 32 random
 * bytes handed to the browser once; Redis holds only their SHA-256, for 30
 * seconds, with the user, session and audience. Redeeming is `GETDEL`, which
 * is atomic, so a ticket works exactly once. Losing Redis loses nothing
 * durable: the client asks for another ticket (ADR 0011).
 */

function keyOf(ticket: string): string {
  return TICKET.keyPrefix + createHash("sha256").update(ticket).digest("hex");
}

export interface IssuedTicket {
  ticket: string;
  expiresAt: Date;
}

export interface IssueTicketOptions {
  /** Lifetime in milliseconds. Tests shorten it; everything else uses 30 s. */
  ttlMs?: number;
  now?: Date;
}

/**
 * Stores a new ticket and returns it. Throws when Redis is unavailable; the
 * caller answers `503 UNAVAILABLE`.
 */
export async function issueTicket(
  redis: RedisClient,
  input: Omit<TicketRecord, "issuedAt">,
  options: IssueTicketOptions = {},
): Promise<IssuedTicket> {
  const now = options.now ?? new Date();
  const ttlMs = options.ttlMs ?? TICKET.ttlSeconds * 1000;
  const ticket = randomBytes(TICKET.bytes).toString("base64url");
  const record = ticketRecordSchema.parse({ ...input, issuedAt: now.toISOString() });
  const reply = await redis.set(keyOf(ticket), JSON.stringify(record), "PX", ttlMs);
  if (reply !== "OK") throw new Error("ticket was not stored");
  return { ticket, expiresAt: new Date(now.getTime() + ttlMs) };
}

/**
 * Redeems a ticket: its record, or `null` when it is unknown, expired,
 * already used or malformed. Throws only when Redis is unavailable.
 */
export async function redeemTicket(
  redis: RedisClient,
  ticket: string,
): Promise<TicketRecord | null> {
  const raw = await redis.getdel(keyOf(ticket));
  if (raw === null) return null;
  try {
    const parsed = ticketRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
