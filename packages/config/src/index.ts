import { existsSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { z } from "zod";

export interface ConfigIssue {
  variable: string;
  message: string;
}

/** Thrown when the environment does not satisfy a schema. Never contains values. */
export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(
      "Invalid configuration:\n" +
        issues.map((issue) => `  - ${issue.variable}: ${issue.message}`).join("\n"),
    );
    this.name = "ConfigError";
    this.issues = issues;
  }
}

type Env = Record<string, string | undefined>;

/**
 * Parses an environment against a schema. Error messages name the variable
 * and the rule that failed, never the offending value, so that a mistyped
 * secret is not echoed into logs.
 */
export function parseEnv<S extends z.ZodType>(schema: S, env: Env = process.env): z.output<S> {
  const result = schema.safeParse(env);
  if (result.success) {
    return result.data;
  }
  const issues = result.error.issues.map((issue) => ({
    variable: issue.path.length > 0 ? issue.path.map(String).join(".") : "(environment)",
    message:
      issue.code === "invalid_type" && issue.input === undefined ? "is required" : issue.message,
  }));
  throw new ConfigError(issues);
}

/** Parses the environment or prints a clear message and exits with code 1. */
export function loadEnvOrExit<S extends z.ZodType>(
  schema: S,
  options: { env?: Env; service: string },
): z.output<S> {
  try {
    return parseEnv(schema, options.env ?? process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`[${options.service}] ${error.message}\n`);
      process.stderr.write(`[${options.service}] Refusing to start. See .env.example.\n`);
      process.exit(1);
    }
    throw error;
  }
}

/**
 * Loads the nearest `.env` file found by walking up from `startDir`.
 * Development and test convenience only: variables already set in the real
 * environment always win, and a missing file is not an error.
 */
export function loadDotEnvIfPresent(startDir: string = process.cwd()): string | undefined {
  let dir = startDir;
  const root = parse(dir).root;
  for (;;) {
    const candidate = join(dir, ".env");
    if (existsSync(candidate)) {
      process.loadEnvFile(candidate);
      return candidate;
    }
    if (dir === root) {
      return undefined;
    }
    dir = dirname(dir);
  }
}

const connectionUrl = (protocols: readonly string[]) =>
  z
    .string({ error: "is required" })
    .min(1, "must not be empty")
    .refine(
      (value) => {
        try {
          return protocols.includes(new URL(value).protocol);
        } catch {
          return false;
        }
      },
      { message: `must be a URL starting with ${protocols.map((p) => `${p}//`).join(" or ")}` },
    );

const port = (fallback: number) => z.coerce.number().int().min(1).max(65535).default(fallback);

export const postgresUrlSchema = connectionUrl(["postgres:", "postgresql:"]);
export const redisUrlSchema = connectionUrl(["redis:", "rediss:"]);

/** Variables common to every process. None of them is a secret. */
export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

/** Connection settings have no defaults: a missing credential must stop the process. */
const dataStoresSchema = z.object({
  DATABASE_URL: postgresUrlSchema,
  REDIS_URL: redisUrlSchema,
});

const nodeProcessSchema = z.object({
  BIND_HOST: z.string().min(1).default("127.0.0.1"),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),
});

const booleanFlag = z
  .enum(["true", "false", "1", "0"], { error: 'must be "true" or "false"' })
  .default("false")
  .transform((value) => value === "true" || value === "1");

/**
 * The public origin of the web app, for example `https://app.example.com`.
 * Origin checks (CSRF) and Better Auth's base URL use it. Scheme, host and
 * optional port only: no path, query or trailing slash.
 */
export const appOriginSchema = z.string({ error: "is required" }).refine(
  (value) => {
    try {
      const url = new URL(value);
      return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value;
    } catch {
      return false;
    }
  },
  { message: "must be an origin such as https://app.example.com (no path or trailing slash)" },
);

/**
 * The public WebSocket URL of the realtime gateway, for example
 * `wss://rt.example.com/ws`. `web` returns it with every connection ticket.
 */
export const realtimeUrlSchema = z.string().refine(
  (value) => {
    try {
      const url = new URL(value);
      return (url.protocol === "wss:" || url.protocol === "ws:") && url.pathname === "/ws";
    } catch {
      return false;
    }
  },
  { message: "must be a WebSocket URL ending in /ws, such as wss://rt.example.com/ws" },
);

const LOCAL_REALTIME_URL = "ws://127.0.0.1:4000/ws";

const webEnvFields = baseEnvSchema.extend(dataStoresSchema.shape).extend({
  /**
   * Deployment environment of the web app. `production` enables HSTS and
   * hides the development-only design showcase. Separate from NODE_ENV,
   * which Next.js sets to `production` for every built server.
   */
  APP_ENV: z.enum(["development", "test", "production"]).default("production"),
  APP_ORIGIN: appOriginSchema,
  /** Signs session cookies. Rotating it signs every user out. */
  AUTH_SECRET: z
    .string({ error: "is required" })
    .min(32, "must be at least 32 characters")
    .refine((value) => new Set(value).size >= 10, {
      message: "must not be a repeated or trivially simple value",
    }),
  /**
   * When true, the client IP is taken from `X-Forwarded-For` (the address
   * the trusted proxy appended) and an incoming `X-Request-Id` is kept.
   * Enable only behind a proxy that overwrites those headers.
   */
  TRUST_PROXY: booleanFlag,
  PORT: port(3000),
  /** Bind address of the web server (Next.js convention; Compose and images set 0.0.0.0). */
  HOSTNAME: z.string().min(1).default("127.0.0.1"),
  SHUTDOWN_TIMEOUT_MS: nodeProcessSchema.shape.SHUTDOWN_TIMEOUT_MS,
  /**
   * Where browsers reach the gateway. Required in production; elsewhere it
   * defaults to the local gateway port.
   */
  REALTIME_URL: realtimeUrlSchema.optional(),
});

export const webEnvSchema = webEnvFields
  .superRefine((env, context) => {
    if (env.APP_ENV === "production" && env.REALTIME_URL === undefined) {
      context.addIssue({ code: "custom", path: ["REALTIME_URL"], message: "is required" });
    }
  })
  .transform((env) => ({ ...env, REALTIME_URL: env.REALTIME_URL ?? LOCAL_REALTIME_URL }));

const tuning = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

export const realtimeEnvSchema = baseEnvSchema
  .extend(dataStoresSchema.shape)
  .extend(nodeProcessSchema.shape)
  .extend({
    /** Private port: `/healthz`, `/readyz`, `/metrics`. Never exposed to the internet. */
    REALTIME_PORT: port(4001),
    /** Public port: the WebSocket gateway at `/ws`. */
    REALTIME_PUBLIC_PORT: port(4000),
    /** The only `Origin` a WebSocket upgrade is accepted from: the web app's. */
    APP_ORIGIN: appOriginSchema,
    /** As for `web`: take the client IP from the trusted proxy's `X-Forwarded-For`. */
    TRUST_PROXY: booleanFlag,
    /**
     * Protocol timings (REALTIME_PROTOCOL §8, §9). The defaults are the
     * documented values; each can only be lowered. Tests shorten them.
     */
    REALTIME_SWEEP_INTERVAL_MS: tuning(60_000, 200, 60_000),
    REALTIME_IDLE_TIMEOUT_MS: tuning(60_000, 200, 60_000),
    REALTIME_PING_INTERVAL_MS: tuning(30_000, 100, 30_000),
    REALTIME_DRAIN_WAIT_MS: tuning(10_000, 0, 10_000),
  });

export const workerEnvSchema = baseEnvSchema
  .extend(dataStoresSchema.shape)
  .extend(nodeProcessSchema.shape)
  .extend({ WORKER_PORT: port(4002) });

/** The migration step runs as the owner role and needs the name of the app role to grant to. */
export const migrateEnvSchema = baseEnvSchema.extend({
  DATABASE_OWNER_URL: postgresUrlSchema,
});

export type WebEnv = z.output<typeof webEnvSchema>;
export type RealtimeEnv = z.output<typeof realtimeEnvSchema>;
export type WorkerEnv = z.output<typeof workerEnvSchema>;
export type MigrateEnv = z.output<typeof migrateEnvSchema>;
