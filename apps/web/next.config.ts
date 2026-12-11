import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// Security headers, the CSP nonce, request IDs and the client IP are set by
// the custom server (server/edge.ts), which runs in front of every request.
const config: NextConfig = {
  outputFileTracingRoot: fileURLToPath(new URL("../..", import.meta.url)),
  poweredByHeader: false,
  reactStrictMode: true,
  // Server-only drivers stay as Node modules instead of being bundled.
  serverExternalPackages: ["pg", "pino", "ioredis", "pg-boss"],
};

export default config;
