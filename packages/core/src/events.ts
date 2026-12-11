import { type OutboundEvent, toWire } from "@syncspace/contracts";
import type { Transaction } from "@syncspace/db";
import type { RepublishJob } from "@syncspace/jobs";
import type { ServiceContext } from "./context.js";

/**
 * Events after commit (ARCHITECTURE §7.1, ADR 0009). Services collect the
 * protocol events of a change while its transaction runs and hand them to
 * the publisher only once the transaction has committed. A transaction that
 * throws (a refusal, a rollback) publishes nothing.
 */

export interface EventPublisher {
  /** Publishes committed changes. Never throws: the change is already durable. */
  publish(events: readonly OutboundEvent[]): Promise<void>;
}

export type Emit = (event: OutboundEvent) => void;

/**
 * Runs `work` in one transaction and publishes what it emitted after the
 * commit. The only way messaging and tenancy services publish.
 */
export async function transactionWithEvents<T>(
  ctx: ServiceContext,
  work: (tx: Transaction, emit: Emit) => Promise<T>,
): Promise<T> {
  const events: OutboundEvent[] = [];
  const result = await ctx.db.transaction((tx) => work(tx, (event) => events.push(event)));
  // Reached only after COMMIT returned.
  if (events.length > 0 && ctx.events !== undefined) await ctx.events.publish(events);
  return result;
}

export interface PublisherDependencies {
  /** Redis `PUBLISH` (`@syncspace/bus`). */
  publish: (channel: string, message: string) => Promise<unknown>;
  /** Enqueues `realtime.republish` (`@syncspace/jobs`). */
  enqueueRepublish: (job: RepublishJob) => Promise<void>;
  /** Where failures are reported; nothing in them is user content. */
  onError?: (error: unknown, context: Record<string, unknown>) => void;
}

/**
 * Publishes each event to its Redis channel (REALTIME_PROTOCOL §4). When a
 * message event cannot be published, one `realtime.republish` job per
 * conversation is enqueued from the lowest failed sequence: the job
 * publishes the current state of every message changed since, and clients
 * drop what they already applied by `seq` (§14). Other events are not
 * retried: clients recover them by refetching on reconnect (§10.3), and the
 * gateway's 60 s sweep re-checks access (§9).
 */
export function createEventPublisher(deps: PublisherDependencies): EventPublisher {
  return {
    async publish(events) {
      const republish = new Map<string, RepublishJob>();
      for (const event of events) {
        try {
          // toWire validates the payload with its contract schema.
          const { channel, envelope } = toWire(event);
          await deps.publish(channel, JSON.stringify(envelope));
        } catch (error) {
          deps.onError?.(error, { stage: "publish", scope: event.scope, t: event.t });
          if (event.scope === "conversation" && event.seq !== undefined) {
            const pending = republish.get(event.conversationId);
            if (pending === undefined || event.seq < pending.fromSequence) {
              republish.set(event.conversationId, {
                workspaceId: event.workspaceId,
                conversationId: event.conversationId,
                fromSequence: event.seq,
              });
            }
          }
        }
      }
      for (const job of republish.values()) {
        try {
          await deps.enqueueRepublish(job);
        } catch (error) {
          // Both Redis and the queue failed: clients still recover by resync.
          deps.onError?.(error, { stage: "enqueue", conversationId: job.conversationId });
        }
      }
    },
  };
}
