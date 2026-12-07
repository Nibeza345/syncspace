import { pino, stdSerializers, type DestinationStream, type Logger } from "pino";
import { redactDeep } from "./redact.js";

export type { Logger } from "pino";

export interface LoggerOptions {
  service: string;
  level?: string;
  /** Defaults to stdout. Tests pass a stream to capture output. */
  destination?: DestinationStream;
}

function serializeError(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return redactDeep(error);
  }
  // Keep type, message and stack; drop arbitrary attached properties, which
  // is where drivers put connection strings and query parameters.
  const serialized = stdSerializers.err(error);
  return { type: serialized.type, message: serialized.message, stack: serialized.stack };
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
    },
    options.destination ?? pino.destination({ dest: 1, sync: true }),
  );
}
