import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";

function normalizeIp(value: string): string | undefined {
  let candidate = value.trim();
  if (candidate.startsWith("::ffff:") && isIP(candidate.slice(7)) === 4) {
    candidate = candidate.slice(7);
  }
  return isIP(candidate) === 0 ? undefined : candidate;
}

/**
 * The client IP, for rate-limit keys (API.md §6, REALTIME_PROTOCOL §11).
 * With a trusted proxy it is the last address in `X-Forwarded-For` (the one
 * the proxy appended); otherwise the socket's. A client cannot choose its
 * own address in either case. Used by the web edge and the realtime gateway.
 */
export function resolveClientIp(
  headers: IncomingHttpHeaders,
  socketAddress: string | undefined,
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const raw = headers["x-forwarded-for"];
    const forwarded = (Array.isArray(raw) ? raw.join(",") : raw)?.split(",") ?? [];
    for (let index = forwarded.length - 1; index >= 0; index -= 1) {
      const ip = normalizeIp(forwarded[index] ?? "");
      if (ip !== undefined) return ip;
    }
  }
  return normalizeIp(socketAddress ?? "") ?? "unknown";
}
