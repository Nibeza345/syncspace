import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

/** Asks the OS for a free TCP port on loopback. */
export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address !== null && typeof address === "object") {
          resolve(address.port);
        } else {
          reject(new Error("Could not determine a free port"));
        }
      });
    });
  });
}

export interface SpawnedProcess {
  child: ChildProcess;
  /** Everything written to stdout and stderr so far. */
  output: () => string;
  /** Parsed JSON log lines written so far. */
  logs: () => Record<string, unknown>[];
  /** Resolves when a log line with this `msg` appears; rejects on timeout or exit. */
  waitForLog: (msg: string, timeoutMs?: number) => Promise<Record<string, unknown>>;
  /** Resolves with the exit code once the process has exited. */
  exited: Promise<number | null>;
  /**
   * Asks the process to shut down gracefully and resolves with its exit code.
   * POSIX: a real SIGTERM. Windows has no signals — `kill("SIGTERM")` there
   * terminates the process without running handlers — so an IPC
   * `{ type: "shutdown" }` message is sent, which the process treats the same.
   */
  shutdown: (timeoutMs?: number) => Promise<number | null>;
  kill: () => void;
}

export interface SpawnOptions {
  /** Extra command-line arguments after the entry point. */
  args?: string[];
  /** Working directory of the child (default: this process's). */
  cwd?: string;
}

/** Starts a built Node entry point as a child process with exactly `env`. */
export function spawnProcess(
  entry: string,
  env: Record<string, string>,
  options: SpawnOptions = {},
): SpawnedProcess {
  const useIpc = process.platform === "win32";
  const child = spawn(process.execPath, [entry, ...(options.args ?? [])], {
    cwd: options.cwd,
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env },
    stdio: useIpc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  let buffer = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (buffer += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (buffer += chunk));

  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
  });

  const logs = (): Record<string, unknown>[] =>
    buffer
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return [];
        }
      });

  const waitForLog = async (msg: string, timeoutMs = 15_000): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = logs().find((line) => line.msg === msg);
      if (found !== undefined) {
        return found;
      }
      if (child.exitCode !== null) {
        throw new Error(
          `Process exited with ${child.exitCode} before logging "${msg}":\n${buffer}`,
        );
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for log "${msg}":\n${buffer}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  const shutdown = async (timeoutMs = 15_000): Promise<number | null> => {
    if (child.exitCode !== null) {
      return child.exitCode;
    }
    if (useIpc) {
      child.send({ type: "shutdown" });
    } else {
      child.kill("SIGTERM");
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Process did not exit in ${timeoutMs} ms`)),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([exited, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    child,
    output: () => buffer,
    logs,
    waitForLog,
    exited,
    shutdown,
    kill: () => void child.kill("SIGKILL"),
  };
}
