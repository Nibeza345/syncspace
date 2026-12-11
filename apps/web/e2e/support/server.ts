import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type GatewayProcess,
  getFreePort,
  getTestEnv,
  spawnProcess,
  type SpawnedProcess,
  startGateway,
} from "@syncspace/testing";

/** Fake, test-only signing secret. */
export const E2E_AUTH_SECRET = "e2e-only-auth-secret-not-for-production-use-0000";
export const MAIN_PORT = 3100;
export const MAIN_URL = `http://127.0.0.1:${MAIN_PORT}`;

const webDir = fileURLToPath(new URL("../..", import.meta.url));
export const LOG_DIR = join(webDir, "test-results", "server-logs");

export interface WebServerOptions {
  databaseUrl: string;
  redisUrl?: string;
  trustProxy: boolean;
  port?: number;
  /** The gateway URL returned with tickets (default: the local gateway port). */
  realtimeUrl?: string;
  /** Also write the output to this file in LOG_DIR. */
  logFile?: string;
}

export interface WebServer {
  url: string;
  process: SpawnedProcess;
  stop: () => Promise<void>;
}

/** Starts the built web app (`pnpm build` first) behind its custom server. */
export async function startWebServer(options: WebServerOptions): Promise<WebServer> {
  const port = options.port ?? (await getFreePort());
  const url = `http://127.0.0.1:${port}`;
  const child = spawnProcess(
    "server/main.ts",
    {
      NODE_ENV: "production",
      APP_ENV: "test",
      LOG_LEVEL: "info",
      APP_ORIGIN: url,
      AUTH_SECRET: E2E_AUTH_SECRET,
      DATABASE_URL: options.databaseUrl,
      REDIS_URL: options.redisUrl ?? getTestEnv().redisUrl,
      TRUST_PROXY: String(options.trustProxy),
      ...(options.realtimeUrl === undefined ? {} : { REALTIME_URL: options.realtimeUrl }),
      HOSTNAME: "127.0.0.1",
      PORT: String(port),
      NEXT_TELEMETRY_DISABLED: "1",
      ...(process.env.TEMP === undefined ? {} : { TEMP: process.env.TEMP, TMP: process.env.TEMP }),
    },
    { cwd: webDir },
  );
  if (options.logFile !== undefined) {
    await mkdir(LOG_DIR, { recursive: true });
    const file = createWriteStream(join(LOG_DIR, options.logFile));
    child.child.stdout?.pipe(file);
    child.child.stderr?.pipe(file);
  }
  try {
    await child.waitForLog("started", 60_000);
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    url,
    process: child,
    stop: async () => {
      await child.shutdown().catch(() => child.kill());
    },
  };
}

const realtimeEntry = fileURLToPath(new URL("../../../realtime/dist/index.js", import.meta.url));

/**
 * Starts the built realtime gateway (a separate process, by path: apps never
 * import apps) for the main web server: it accepts WebSocket upgrades from
 * that server's origin only and, like it, trusts X-Forwarded-For so each
 * test connects from its own client IP.
 */
export async function startRealtimeGateway(
  databaseUrl: string,
  options: {
    /** The web origin whose upgrades are accepted (default: the main server). */
    appOrigin?: string;
    redisUrl?: string;
    env?: Record<string, string>;
    ports?: { private: number; public: number };
    logFile?: string;
  } = {},
): Promise<GatewayProcess> {
  const gateway = await startGateway({
    entry: realtimeEntry,
    databaseUrl,
    appOrigin: options.appOrigin ?? MAIN_URL,
    ...(options.redisUrl === undefined ? {} : { redisUrl: options.redisUrl }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.ports === undefined ? {} : { ports: options.ports }),
  });
  await mkdir(LOG_DIR, { recursive: true });
  const file = createWriteStream(join(LOG_DIR, options.logFile ?? "realtime.log"), { flags: "a" });
  file.write(gateway.process.output());
  gateway.process.child.stdout?.pipe(file);
  gateway.process.child.stderr?.pipe(file);
  return gateway;
}
