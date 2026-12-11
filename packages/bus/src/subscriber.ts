import { Redis } from "ioredis";

/**
 * One Redis connection in subscriber mode for a whole realtime instance
 * (ARCHITECTURE §9, ADR 0011), with channel subscriptions reference-counted
 * across the instance's local connections: the instance is subscribed to a
 * channel only while something local holds it, so Redis traffic scales with
 * active topics.
 *
 * Messages of one connection arrive in publish order, which is what gives
 * every local socket the same order per conversation.
 *
 * Pub/sub is at-most-once and subscriptions die with the connection. After
 * every reconnect this resubscribes all held channels and then calls
 * `onReady(true)`, so the owner can look for what was missed (the gateway
 * runs its revalidation sweep, which sends head hints).
 */

export interface ChannelSubscriberOptions {
  url: string;
  /** Shown in `CLIENT LIST`. */
  connectionName: string;
  /** Channels held for the whole life of the subscriber (for example `rt:control`). */
  channels?: readonly string[];
  onMessage: (channel: string, message: string) => void;
  /** Called when every held channel is subscribed; `reconnected` is false the first time. */
  onReady?: (reconnected: boolean) => void;
  onError?: (error: Error) => void;
  connectTimeoutMs?: number;
}

export interface ChannelSubscriber {
  /**
   * Takes a reference to the channel. Resolves once Redis has confirmed the
   * subscription; rejects (holding nothing) when Redis is not available.
   */
  acquire: (channel: string) => Promise<void>;
  /** Drops one reference; the last one unsubscribes at Redis. */
  release: (channel: string) => void;
  /** Connected, and every held channel is subscribed on this connection. */
  isReady: () => boolean;
  /** Distinct channels held. */
  channelCount: () => number;
  close: () => Promise<void>;
}

const RESUBSCRIBE_CHUNK = 500;

export function createChannelSubscriber(options: ChannelSubscriberOptions): ChannelSubscriber {
  const client = new Redis(options.url, {
    connectionName: options.connectionName,
    connectTimeout: options.connectTimeoutMs ?? 2000,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    // Resubscribing is done here, so that `onReady` fires after it.
    autoResubscribe: false,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
  });
  const refs = new Map<string, number>((options.channels ?? []).map((channel) => [channel, 1]));
  /** Subscribes in flight or confirmed on the current connection. */
  const active = new Map<string, Promise<void>>();
  let synced = false;
  let everReady = false;
  let closed = false;

  const report = (error: unknown): void => {
    options.onError?.(error instanceof Error ? error : new Error(String(error)));
  };

  client.on("error", report);
  client.on("message", (channel: string, message: string) => options.onMessage(channel, message));
  client.on("close", () => {
    synced = false;
    active.clear();
  });
  client.on("ready", () => {
    void (async () => {
      const channels = [...refs.keys()];
      try {
        for (let index = 0; index < channels.length; index += RESUBSCRIBE_CHUNK) {
          const chunk = channels.slice(index, index + RESUBSCRIBE_CHUNK);
          const done = client.subscribe(...chunk).then(() => undefined);
          for (const channel of chunk) active.set(channel, done);
          await done;
        }
      } catch (error) {
        // The connection dropped again; the next `ready` starts over.
        report(error);
        return;
      }
      if (client.status !== "ready") return;
      synced = true;
      const reconnected = everReady;
      everReady = true;
      options.onReady?.(reconnected);
    })();
  });

  const drop = (channel: string): void => {
    const count = refs.get(channel) ?? 0;
    if (count > 1) {
      refs.set(channel, count - 1);
      return;
    }
    refs.delete(channel);
    if (active.delete(channel) && client.status === "ready") {
      client.unsubscribe(channel).catch(report);
    }
  };

  return {
    async acquire(channel) {
      if (closed || client.status !== "ready") {
        throw new Error("Redis subscriber is not connected");
      }
      refs.set(channel, (refs.get(channel) ?? 0) + 1);
      let pending = active.get(channel);
      if (pending === undefined) {
        pending = client.subscribe(channel).then(() => undefined);
        active.set(channel, pending);
      }
      try {
        await pending;
      } catch (error) {
        if (active.get(channel) === pending) active.delete(channel);
        drop(channel);
        throw error;
      }
    },
    release: drop,
    isReady: () => !closed && client.status === "ready" && synced,
    channelCount: () => refs.size,
    async close() {
      closed = true;
      if (client.status === "end") return;
      const ended = new Promise<void>((resolve) => client.once("end", () => resolve()));
      client.disconnect();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        ended,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
