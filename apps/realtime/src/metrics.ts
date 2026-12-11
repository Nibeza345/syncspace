/**
 * Gateway metrics as plain counters and gauges (ARCHITECTURE §11.2). They
 * are read through `/metrics` on the private port; the OpenTelemetry
 * exporter (MR) will read the same functions.
 */
export interface MetricsSnapshot {
  /** Open, authenticated connections. */
  connections: number;
  connectionsOpened: number;
  /** Topic subscriptions held, the automatic user topic included. */
  subscriptions: number;
  eventsDelivered: number;
  closesByCode: Record<string, number>;
  handshakeFailures: number;
  slowConsumerDisconnects: number;
  revocations: { push: number; sweep: number };
  headHints: number;
  sweeps: { count: number; lastMs: number; maxMs: number; totalMs: number };
  /** Distinct Redis channels this instance is subscribed to. */
  redisChannels: number;
  rssBytes: number;
}

export interface Metrics {
  connectionOpened: () => void;
  connectionClosed: (code: number, authenticated: boolean) => void;
  subscriptionsChanged: (delta: number) => void;
  eventsDelivered: (count: number) => void;
  slowConsumerDisconnected: () => void;
  revocationApplied: (source: "push" | "sweep") => void;
  headHintSent: () => void;
  sweepCompleted: (durationMs: number) => void;
  snapshot: (redisChannels: number) => MetricsSnapshot;
}

export function createMetrics(): Metrics {
  let connections = 0;
  let connectionsOpened = 0;
  let subscriptions = 0;
  let eventsDelivered = 0;
  let handshakeFailures = 0;
  let slowConsumerDisconnects = 0;
  let headHints = 0;
  const revocations = { push: 0, sweep: 0 };
  const sweeps = { count: 0, lastMs: 0, maxMs: 0, totalMs: 0 };
  const closesByCode = new Map<number, number>();
  return {
    connectionOpened() {
      connections += 1;
      connectionsOpened += 1;
    },
    connectionClosed(code, authenticated) {
      if (authenticated) connections -= 1;
      else handshakeFailures += 1;
      closesByCode.set(code, (closesByCode.get(code) ?? 0) + 1);
    },
    subscriptionsChanged(delta) {
      subscriptions += delta;
    },
    eventsDelivered(count) {
      eventsDelivered += count;
    },
    slowConsumerDisconnected() {
      slowConsumerDisconnects += 1;
    },
    revocationApplied(source) {
      revocations[source] += 1;
    },
    headHintSent() {
      headHints += 1;
    },
    sweepCompleted(durationMs) {
      sweeps.count += 1;
      sweeps.lastMs = durationMs;
      sweeps.maxMs = Math.max(sweeps.maxMs, durationMs);
      sweeps.totalMs += durationMs;
    },
    snapshot(redisChannels) {
      return {
        connections,
        connectionsOpened,
        subscriptions,
        eventsDelivered,
        closesByCode: Object.fromEntries([...closesByCode].map(([code, n]) => [String(code), n])),
        handshakeFailures,
        slowConsumerDisconnects,
        revocations: { ...revocations },
        headHints,
        sweeps: { ...sweeps },
        redisChannels,
        rssBytes: process.memoryUsage.rss(),
      };
    },
  };
}
