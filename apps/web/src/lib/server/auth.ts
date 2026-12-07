import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@syncspace/contracts";
import { newId, schema } from "@syncspace/db";
import { scrubErrorText } from "@syncspace/observability";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { CLIENT_IP_HEADER } from "./http";
import { getServerResources } from "./resources";

/**
 * Better Auth configuration (ADR 0004, API.md §3, SCHEMA.md §4.1–§4.4).
 * Only this module imports `better-auth` (ESLint enforces it for apps/web).
 */

export const SESSION_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;
export const SESSION_UPDATE_AGE_SECONDS = 24 * 60 * 60;
export const COOKIE_PREFIX = "syncspace";

const EMAIL_PATTERN = /[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g;

/** Better Auth writes some emails into log messages; they are personal data. */
function redactEmails(text: string): string {
  return text.replace(EMAIL_PATTERN, "[email]");
}

function createAuth() {
  const { env, db, logger } = getServerResources();
  const secure = new URL(env.APP_ORIGIN).protocol === "https:";
  const authLogger = logger.child({ component: "better-auth" });

  return betterAuth({
    appName: "SyncSpace",
    baseURL: env.APP_ORIGIN,
    basePath: "/api/auth",
    secret: env.AUTH_SECRET,
    trustedOrigins: [env.APP_ORIGIN],
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { ...schema },
      usePlural: true,
      transaction: true,
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      autoSignIn: true,
    },
    session: {
      // Seven-day sliding expiry: a request after `updateAge` extends it.
      expiresIn: SESSION_EXPIRES_IN_SECONDS,
      updateAge: SESSION_UPDATE_AGE_SECONDS,
      // Every request reads the session row, so a revocation is effective on
      // the very next request (ROADMAP M1 criterion 5).
      cookieCache: { enabled: false },
      // 0 disables the "fresh session" requirement, which in 1.7.29 would
      // refuse list-sessions for any session older than a day.
      freshAge: 0,
    },
    // SyncSpace enforces its own limits (API.md §6) before Better Auth runs.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    // Unexpected errors propagate to the SyncSpace route wrapper, which logs
    // them through the scrubbing logger and answers 500 INTERNAL. Without
    // this, Better Auth's router prints the raw error, query parameters
    // included, to the console.
    onAPIError: { throw: true },
    advanced: {
      useSecureCookies: secure,
      cookiePrefix: COOKIE_PREFIX,
      // The custom server sets this header from the socket, or from the
      // trusted proxy, after removing any client-supplied value.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      database: { generateId: () => newId() },
    },
    logger: {
      level: "info",
      // Never pass Better Auth's extra arguments through as data: they can be
      // request bodies or driver errors. Errors keep type and scrubbed message.
      log: (level, message, ...args) => {
        const error = args.find((arg): arg is Error => arg instanceof Error);
        const fields =
          error === undefined
            ? {}
            : { errorType: error.name, errorMessage: redactEmails(scrubErrorText(error.message)) };
        authLogger[level](fields, redactEmails(message));
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

const globalStore = globalThis as typeof globalThis & { __syncspaceAuth?: Auth };

/** The Better Auth instance, created on first use (the build needs no secrets). */
export function getAuth(): Auth {
  globalStore.__syncspaceAuth ??= createAuth();
  return globalStore.__syncspaceAuth;
}
