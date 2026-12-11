import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { formatWithOptions } from "node:util";
import {
  createRequestId,
  resolveClientIp,
  resolveRequestId,
  scrubErrorText,
} from "@syncspace/observability";

/**
 * What the custom server does to every request before Next.js sees it
 * (ARCHITECTURE §12, API.md §1). Pure functions over plain headers, so the
 * unit tests need no server.
 */

export const CLIENT_IP_HEADER = "x-syncspace-client-ip";
export const NONCE_HEADER = "x-nonce";
export const REQUEST_ID_HEADER = "x-request-id";

export interface EdgeSettings {
  /** `TRUST_PROXY`: take the client IP and request ID from the proxy. */
  trustProxy: boolean;
  /** `APP_ENV=production`: send HSTS and upgrade insecure requests. */
  production: boolean;
  /** `next dev`: allow what React's development build and HMR need. */
  dev: boolean;
  /**
   * The realtime gateway's origin (`ws://host:port` or `wss://host`), from
   * `REALTIME_URL`. The only cross-origin target the browser may connect to.
   */
  realtimeOrigin?: string;
}

/**
 * The origin of the gateway URL for `connect-src`: scheme, host and port,
 * never a path and never a wildcard. Throws on anything but `ws:` or `wss:`.
 */
export function realtimeOriginOf(realtimeUrl: string): string {
  const url = new URL(realtimeUrl);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("REALTIME_URL must be a ws: or wss: URL");
  }
  return `${url.protocol}//${url.host}`;
}

/** Headers only the trusted proxy may set. Removed when TRUST_PROXY is off. */
const FORWARDING_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "forwarded",
  "x-real-ip",
];

/** Headers only this server may set. Always removed from the client request. */
const INTERNAL_HEADERS = [
  CLIENT_IP_HEADER,
  NONCE_HEADER,
  "content-security-policy",
  "content-security-policy-report-only",
  // Next.js internal header (CVE-2025-29927); never accepted from outside.
  "x-middleware-subrequest",
];

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(",") : value;
}

// The client IP rule is shared with the realtime gateway.
export { resolveClientIp };

export interface EdgeContext {
  requestId: string;
  nonce: string;
  clientIp: string;
}

/**
 * Removes headers the client must not control, then sets the request ID,
 * client IP and CSP nonce for the application. Mutates `headers`.
 */
export function prepareRequest(
  headers: IncomingHttpHeaders,
  socketAddress: string | undefined,
  settings: EdgeSettings,
): EdgeContext {
  const clientIp = resolveClientIp(headers, socketAddress, settings.trustProxy);
  const requestId = settings.trustProxy
    ? resolveRequestId(single(headers[REQUEST_ID_HEADER]))
    : createRequestId();
  const nonce = randomBytes(16).toString("base64");

  for (const name of INTERNAL_HEADERS) delete headers[name];
  if (!settings.trustProxy) {
    for (const name of FORWARDING_HEADERS) delete headers[name];
    // Next.js fills X-Forwarded-For from the socket when it is absent.
    headers["x-forwarded-for"] = clientIp;
  }
  headers[REQUEST_ID_HEADER] = requestId;
  headers[CLIENT_IP_HEADER] = clientIp;
  headers[NONCE_HEADER] = nonce;
  // Next.js reads the nonce for its own scripts from this request header.
  headers["content-security-policy"] = contentSecurityPolicy(nonce, settings);
  return { requestId, nonce, clientIp };
}

/**
 * Nonce-based CSP. Scripts run only with this response's nonce (and what
 * they load, via 'strict-dynamic'); no 'unsafe-inline' for scripts. Styles
 * allow inline because React and Radix set `style` attributes.
 */
export function contentSecurityPolicy(nonce: string, settings: EdgeSettings): string {
  const script = [`'self'`, `'nonce-${nonce}'`, `'strict-dynamic'`];
  // React's development build evaluates code for stack traces; dev only.
  if (settings.dev) script.push(`'unsafe-eval'`);
  // Production: same-origin requests and exactly one WebSocket origin, the
  // gateway's. Development also needs the hot-reload socket.
  const connect = settings.dev
    ? `'self' ws: wss:`
    : [`'self'`, ...(settings.realtimeOrigin === undefined ? [] : [settings.realtimeOrigin])].join(
        " ",
      );
  const directives = [
    `default-src 'self'`,
    `script-src ${script.join(" ")}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob:`,
    `font-src 'self'`,
    `connect-src ${connect}`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
    `frame-src 'none'`,
    `manifest-src 'self'`,
    `worker-src 'self' blob:`,
  ];
  if (settings.production) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

export const PERMISSIONS_POLICY = [
  "accelerometer=()",
  "camera=()",
  "geolocation=()",
  "gyroscope=()",
  "magnetometer=()",
  "microphone=()",
  "payment=()",
  "usb=()",
  "browsing-topics=()",
].join(", ");

/** Response headers for every response, pages and API alike. */
export function securityHeaders(context: EdgeContext, settings: EdgeSettings): [string, string][] {
  const headers: [string, string][] = [
    ["Content-Security-Policy", contentSecurityPolicy(context.nonce, settings)],
    ["X-Content-Type-Options", "nosniff"],
    ["Referrer-Policy", "strict-origin-when-cross-origin"],
    ["Permissions-Policy", PERMISSIONS_POLICY],
    ["X-Frame-Options", "DENY"],
    ["Cross-Origin-Opener-Policy", "same-origin"],
    ["Cross-Origin-Resource-Policy", "same-origin"],
    ["X-Request-Id", context.requestId],
  ];
  if (settings.production) {
    headers.push(["Strict-Transport-Security", "max-age=63072000; includeSubDomains"]);
  }
  return headers;
}

/** The path for access logs: no query string, which can carry personal data. */
export function logPath(url: string | undefined): string {
  const path = (url ?? "/").split("?")[0] ?? "/";
  return path.length > 200 ? `${path.slice(0, 200)}…` : path;
}

const CONSOLE_METHODS = ["error", "warn", "info", "log", "debug"] as const;

/**
 * Second line of defence for logs: Next.js and libraries print some errors
 * with `console.*` directly, bypassing the structured logger. Everything
 * written that way is formatted and then scrubbed of driver query
 * parameters and URL credentials before it reaches the output.
 */
export function installConsoleGuard(target: Console = console): void {
  for (const method of CONSOLE_METHODS) {
    const original = target[method].bind(target);
    target[method] = (...args: unknown[]) => {
      original(scrubErrorText(formatWithOptions({ colors: false, depth: 6 }, ...args)));
    };
  }
}
