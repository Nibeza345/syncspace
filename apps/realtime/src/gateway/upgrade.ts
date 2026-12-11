import type { IncomingMessage, Server } from "node:http";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import type { RateLimiter, RateLimitRule } from "@syncspace/bus";
import { GATEWAY_LIMITS } from "@syncspace/contracts";
import { type Logger, resolveClientIp } from "@syncspace/observability";
import { WebSocketServer } from "ws";
import type { Gateway } from "./gateway.js";

/**
 * The public HTTP server of the gateway: it only upgrades `/ws`
 * (REALTIME_PROTOCOL §3 step 2, §11). Checks run on the upgrade request,
 * before any WebSocket exists:
 *
 * - `503` while draining;
 * - `403` unless `Origin` is the web app's origin (cross-site WebSocket
 *   hijacking; the session cookie is never used here, ADR 0008);
 * - `429` over 20 upgrades per minute per client IP.
 *
 * `ws` enforces the 16 KiB frame limit in its frame parser, so a larger
 * frame is refused from its header and never reaches the JSON parser.
 */

export interface PublicServerOptions {
  gateway: Gateway;
  appOrigin: string;
  trustProxy: boolean;
  rateLimiter: RateLimiter;
  logger: Logger;
}

const UPGRADE_RULE: RateLimitRule = {
  name: "rt-upgrade",
  limit: GATEWAY_LIMITS.upgradesPerMinutePerIp,
  windowMs: 60_000,
};

const REASONS: Record<number, string> = {
  403: "Forbidden",
  404: "Not Found",
  426: "Upgrade Required",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

function refuse(socket: Duplex, status: number, headers: Record<string, string> = {}): void {
  const lines = [
    `HTTP/1.1 ${status} ${REASONS[status] ?? "Error"}`,
    "Connection: close",
    "Content-Length: 0",
    "Cache-Control: no-store",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  socket.end(`${lines.join("\r\n")}\r\n\r\n`);
}

export function createPublicServer(options: PublicServerOptions): Server {
  const { gateway, logger } = options;
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: GATEWAY_LIMITS.maxFrameBytes,
    // No compression: it costs memory per connection and frames are small.
    perMessageDeflate: false,
    clientTracking: false,
  });

  const server = createServer((req, res) => {
    const known = (req.url ?? "/").split("?")[0] === "/ws";
    res.writeHead(known ? 426 : 404, { "cache-control": "no-store", "content-length": "0" });
    res.end();
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => undefined);
    if ((req.url ?? "/").split("?")[0] !== "/ws") {
      refuse(socket, 404);
      return;
    }
    if (gateway.isDraining()) {
      refuse(socket, 503);
      return;
    }
    const ip = resolveClientIp(req.headers, req.socket.remoteAddress, options.trustProxy);
    if (req.headers.origin !== options.appOrigin) {
      logger.warn({ securityEvent: "origin_rejected" }, "security event");
      refuse(socket, 403);
      return;
    }
    options.rateLimiter.consume(UPGRADE_RULE, `ip:${ip}`).then(
      (result) => {
        if (!result.allowed) {
          logger.warn({ securityEvent: "rate_limited", rule: UPGRADE_RULE.name }, "security event");
          refuse(socket, 429, { "Retry-After": String(result.retryAfterSeconds) });
          return;
        }
        if (gateway.isDraining()) {
          refuse(socket, 503);
          return;
        }
        sockets.handleUpgrade(req, socket, head, (ws) => gateway.accept(ws, ip));
      },
      (error: unknown) => {
        logger.error({ err: error }, "upgrade failed");
        refuse(socket, 503);
      },
    );
  });
  return server;
}
