import { ticketResponseSchema } from "@syncspace/contracts";
import {
  type ConnectionEnvironment,
  RealtimeConnection,
  type SocketLike,
  type TicketResult,
} from "./connection";

/**
 * The browser wiring of the connection manager: the ticket request, the
 * real `WebSocket`, timers, and the window events that pause and resume it.
 * The ticket is passed straight to the manager and never stored or logged.
 */

async function requestTicket(): Promise<TicketResult> {
  let response: Response;
  try {
    response = await fetch("/api/v1/realtime/tickets", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audience: "gateway" }),
    });
  } catch {
    return { kind: "failed" };
  }
  if (response.status === 401) return { kind: "unauthenticated" };
  if (response.status !== 201) {
    const seconds = Number(response.headers.get("retry-after"));
    return Number.isFinite(seconds) && seconds > 0
      ? { kind: "failed", retryAfterMs: seconds * 1000 }
      : { kind: "failed" };
  }
  const parsed = ticketResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return { kind: "failed" };
  return { kind: "ok", ticket: parsed.data.data.ticket, url: parsed.data.data.url };
}

const browserEnvironment: ConnectionEnvironment = {
  requestTicket,
  createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
  setTimeout: (callback, ms) => window.setTimeout(callback, ms),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
  now: () => Date.now(),
  random: () => Math.random(),
  newId: () => crypto.randomUUID(),
  isOnline: () => navigator.onLine,
};

/**
 * Creates this tab's connection and ties it to the window: it pauses while
 * the browser is offline and retries at once on `online`, on focus and when
 * the tab becomes visible. `dispose` stops it and removes the listeners.
 */
export function createBrowserConnection(): { connection: RealtimeConnection; dispose: () => void } {
  const connection = new RealtimeConnection(browserEnvironment);
  const online = () => connection.notifyOnline();
  const offline = () => connection.notifyOffline();
  const focus = () => connection.notifyFocus();
  const visible = () => {
    if (document.visibilityState === "visible") connection.notifyFocus();
  };
  window.addEventListener("online", online);
  window.addEventListener("offline", offline);
  window.addEventListener("focus", focus);
  document.addEventListener("visibilitychange", visible);
  return {
    connection,
    dispose: () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", visible);
      connection.stop();
    },
  };
}
