import type { APIRequestContext } from "@playwright/test";
import { type ReceivedFrame, RealtimeTestClient } from "@syncspace/testing";
import { uniqueIp } from "./clients";
import { MAIN_URL } from "./server";

export interface IssuedTicket {
  ticket: string;
  expiresAt: string;
  url: string;
}

/** `POST /realtime/tickets` as the client's user; throws unless it answers 201. */
export async function requestTicket(client: APIRequestContext): Promise<IssuedTicket> {
  const response = await client.post("/api/v1/realtime/tickets", {
    data: { audience: "gateway" },
  });
  if (response.status() !== 201) {
    throw new Error(`ticket: ${response.status()} ${await response.text()}`);
  }
  return ((await response.json()) as { data: IssuedTicket }).data;
}

/**
 * What the M3c browser client will do: exchange the session for a ticket
 * over HTTP, open the WebSocket at the URL that came with it, send `hello`.
 */
export async function openSocket(
  client: APIRequestContext,
): Promise<{ socket: RealtimeTestClient; welcome: ReceivedFrame }> {
  const issued = await requestTicket(client);
  const socket = await RealtimeTestClient.connect(issued.url, {
    origin: MAIN_URL,
    ip: uniqueIp(),
  });
  const welcome = await socket.hello(issued.ticket);
  return { socket, welcome };
}
