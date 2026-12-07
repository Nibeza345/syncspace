import type { Logger } from "pino";

export interface ShutdownOptions {
  logger: Logger;
  /** Upper bound for `shutdown`. When exceeded the process exits with code 1. */
  timeoutMs: number;
  /** Releases resources. Must be safe to call once. */
  shutdown: (reason: string) => Promise<void>;
}

export interface ShutdownController {
  /** Starts a graceful shutdown programmatically. */
  trigger: (reason: string) => void;
  isShuttingDown: () => boolean;
}

function isShutdownMessage(message: unknown): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: unknown }).type === "shutdown"
  );
}

/**
 * Installs graceful shutdown on SIGTERM and SIGINT with a bounded timeout.
 *
 * Windows has no POSIX signals: a parent that "sends SIGTERM" there
 * terminates the child immediately without running any handler. For that
 * platform (and for supervisors that prefer it) an IPC message
 * `{ type: "shutdown" }` triggers exactly the same path.
 */
export function installShutdownHandlers(options: ShutdownOptions): ShutdownController {
  const { logger, timeoutMs, shutdown } = options;
  let started = false;

  const trigger = (reason: string): void => {
    if (started) {
      logger.warn({ reason }, "shutdown already in progress");
      return;
    }
    started = true;
    logger.info({ reason, timeoutMs }, "shutdown started");

    const timer = setTimeout(() => {
      logger.error({ reason, timeoutMs }, "shutdown timed out, forcing exit");
      process.exit(1);
    }, timeoutMs);
    timer.unref();

    shutdown(reason).then(
      () => {
        clearTimeout(timer);
        logger.info({ reason }, "shutdown complete");
        process.exit(0);
      },
      (error: unknown) => {
        clearTimeout(timer);
        logger.error({ reason, err: error }, "shutdown failed");
        process.exit(1);
      },
    );
  };

  process.on("SIGTERM", () => trigger("SIGTERM"));
  process.on("SIGINT", () => trigger("SIGINT"));
  if (typeof process.send === "function") {
    process.on("message", (message: unknown) => {
      if (isShutdownMessage(message)) {
        trigger("ipc");
      }
    });
  }

  return { trigger, isShuttingDown: () => started };
}
