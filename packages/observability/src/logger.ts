import { pino, stdSerializers, type DestinationStream, type Logger } from "pino";
import { redactDeep } from "./redact.js";
import { currentRequestId } from "./request-id.js";

export type { Logger } from "pino";

export interface LoggerOptions {
  service: string;
  level?: string;
  /** Defaults to stdout. Tests pass a stream to capture output. */
  destination?: DestinationStream;
}

/**
 * Removes values that drivers embed in error *messages*: Drizzle appends the
 * bound query parameters ("params: ..."), which can include session tokens or
 * password hashes, and connection errors can quote a URL with credentials.
 */
export function scrubErrorText(text: string): string {
  return text
    .replace(/\bparams:[\s\S]*/i, "params: [REDACTED]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@");
}

function serializeError(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return redactDeep(error);
  }
  // Keep type, message and stack frames; drop arbitrary attached properties,
  // which is where drivers put connection strings and query parameters.
  const serialized = stdSerializers.err(error);
  const message = scrubErrorText(serialized.message);
  const frames = (serialized.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line));
  return {
    type: serialized.type,
    message,
    stack: [`${serialized.type}: ${message}`, ...frames].join("\n"),
  };
}

/**
 * Structured JSON logger. Every object passed to it goes through
 * `redactDeep`, so sensitive keys are censored however deeply they are nested.
 */
export function createLogger(options: LoggerOptions): Logger {
  return pino(
    {
      level: options.level ?? "info",
      base: { service: options.service },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
        log: (object) => redactDeep(object),
      },
      serializers: { err: serializeError, error: serializeError },
      // Every line written while a request is being handled carries its ID.
      mixin: () => {
        const requestId = currentRequestId();
        return requestId === undefined ? {} : { requestId };
      },
    },
    options.destination ?? pino.destination({ dest: 1, sync: true }),
  );
}
