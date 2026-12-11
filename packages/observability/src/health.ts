import { createServer, type Server, type ServerResponse } from "node:http";

export type HealthCheck = () => Promise<boolean>;

export interface ReadinessResult {
  status: "ok" | "unavailable";
  checks: Record<string, "ok" | "fail">;
}

async function runOne(check: HealthCheck, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([check().catch(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs every check in parallel with a timeout. The result carries status
 * words only: a failing check never exposes its error, host or version.
 */
export async function runReadinessChecks(
  checks: Record<string, HealthCheck>,
  timeoutMs = 2000,
): Promise<ReadinessResult> {
  const names = Object.keys(checks);
  const results = await Promise.all(
    names.map((name) => runOne(checks[name] as HealthCheck, timeoutMs)),
  );
  const out: Record<string, "ok" | "fail"> = {};
  names.forEach((name, index) => {
    out[name] = results[index] === true ? "ok" : "fail";
  });
  return { status: results.every(Boolean) ? "ok" : "unavailable", checks: out };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

export interface HealthServerOptions {
  checks: Record<string, HealthCheck>;
  /** When it returns true, readiness reports unavailable (used while draining). */
  isShuttingDown?: () => boolean;
  checkTimeoutMs?: number;
  /**
   * Extra `GET` paths on this private port, each answering 200 with the
   * returned JSON (for example `/metrics`). Never put secrets in them.
   */
  routes?: Record<string, () => unknown>;
}

/** Minimal HTTP server exposing `/healthz` (liveness) and `/readyz` (readiness). */
export function createHealthServer(options: HealthServerOptions): Server {
  return createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, { status: "method_not_allowed" });
      return;
    }
    if (path === "/healthz") {
      send(res, 200, { status: "ok" });
      return;
    }
    if (path === "/readyz") {
      if (options.isShuttingDown?.() === true) {
        send(res, 503, { status: "unavailable", checks: {} });
        return;
      }
      runReadinessChecks(options.checks, options.checkTimeoutMs).then(
        (result) => send(res, result.status === "ok" ? 200 : 503, result),
        () => send(res, 503, { status: "unavailable", checks: {} }),
      );
      return;
    }
    const routes = options.routes ?? {};
    const route = path !== undefined && Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (route !== undefined) {
      send(res, 200, route());
      return;
    }
    send(res, 404, { status: "not_found" });
  });
}

export function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
