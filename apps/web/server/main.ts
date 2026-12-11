/**
 * The web process: a Node HTTP server in front of Next.js.
 *
 * Next.js alone cannot tell a client-sent `X-Forwarded-For` from one set by
 * a proxy (it fills the header from the socket only when it is absent), so
 * this server owns the edge concerns: client IP, request ID, CSP nonce,
 * security headers and access logs (ARCHITECTURE §12). Run with Node's type
 * stripping: `node server/main.ts` (production) or `--dev`.
 */
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { loadDotEnvIfPresent, loadEnvOrExit, webEnvSchema } from "@syncspace/config";
import {
  closeServer,
  createLogger,
  installShutdownHandlers,
  listen,
  runWithRequestId,
} from "@syncspace/observability";
import next from "next";
import {
  installConsoleGuard,
  logPath,
  prepareRequest,
  realtimeOriginOf,
  securityHeaders,
  type EdgeSettings,
} from "./edge.ts";

const SERVICE = "web";
const dev = process.argv.includes("--dev");
// Next.js picks its development or production runtime from NODE_ENV; the
// command-line flag decides, not a value inherited from a .env file.
Object.assign(process.env, { NODE_ENV: dev ? "development" : "production" });

installConsoleGuard();
loadDotEnvIfPresent();
const env = loadEnvOrExit(webEnvSchema, { service: SERVICE });
const logger = createLogger({ service: SERVICE, level: env.LOG_LEVEL });
const settings: EdgeSettings = {
  trustProxy: env.TRUST_PROXY,
  production: env.APP_ENV === "production",
  dev,
  realtimeOrigin: realtimeOriginOf(env.REALTIME_URL),
};

logger.info({ appEnv: env.APP_ENV, port: env.PORT, trustProxy: env.TRUST_PROXY, dev }, "starting");

const app = next({
  dev,
  dir: fileURLToPath(new URL("..", import.meta.url)),
  hostname: env.HOSTNAME,
  port: env.PORT,
});
const handle = app.getRequestHandler();
await app.prepare();

const server = createServer((req, res) => {
  const started = performance.now();
  const context = prepareRequest(req.headers, req.socket.remoteAddress, settings);
  for (const [name, value] of securityHeaders(context, settings)) res.setHeader(name, value);

  res.on("finish", () => {
    runWithRequestId(context.requestId, () => {
      logger.info(
        {
          method: req.method,
          path: logPath(req.url),
          status: res.statusCode,
          durationMs: Math.round(performance.now() - started),
        },
        "request",
      );
    });
  });

  runWithRequestId(context.requestId, () => {
    handle(req, res).catch((error: unknown) => {
      logger.error({ err: error }, "request handler failed");
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.setHeader("Cache-Control", "private, no-store");
      }
      res.end("Internal Server Error");
    });
  });
});

if (dev) {
  // Hot reload uses WebSockets on the same port.
  const upgrade = app.getUpgradeHandler();
  server.on("upgrade", (req, socket, head) => {
    void upgrade(req, socket, head);
  });
}

installShutdownHandlers({
  logger,
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  shutdown: async () => {
    await closeServer(server);
    await app.close();
  },
});

try {
  await listen(server, env.PORT, env.HOSTNAME);
  logger.info({ port: env.PORT, hostname: env.HOSTNAME }, "started");
} catch (error) {
  logger.fatal({ err: error }, "failed to start");
  process.exit(1);
}
