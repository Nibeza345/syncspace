/**
 * A counting semaphore for work that holds a scarce resource while it waits
 * on something slow. Waiters queue in memory, in arrival order.
 */
export class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  private readonly limit: number;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
    this.limit = limit;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) {
        this.active -= 1;
      } else {
        // Hand the slot straight to the next waiter.
        next();
      }
    }
  }
}

/** Why an `AdmissionQueue` turned a task away. */
export type AdmissionRefusal = "queue_full" | "wait_timeout";

export class AdmissionRefusedError extends Error {
  readonly reason: AdmissionRefusal;

  constructor(reason: AdmissionRefusal) {
    super(`admission refused: ${reason}`);
    this.name = "AdmissionRefusedError";
    this.reason = reason;
  }
}

export interface AdmissionQueueOptions {
  /** Tasks that may run at once. */
  concurrency: number;
  /** Tasks that may wait for a slot; one more is refused at once. */
  queueSize: number;
  /** The longest a task waits for a slot before it is refused. */
  waitMs: number;
}

interface Waiter {
  admit: () => void;
  refuse: (error: AdmissionRefusedError) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * A bounded queue in front of work that needs a scarce resource (the
 * database pool). At most `concurrency` tasks run; up to `queueSize` more
 * wait in arrival order for at most `waitMs`. A task that finds the queue
 * full, or waits too long, is refused with `AdmissionRefusedError` and never
 * starts, so a burst waits briefly or is told to retry instead of failing
 * half-way with a pool timeout.
 */
export class AdmissionQueue {
  private active = 0;
  private readonly waiting: Waiter[] = [];
  private readonly options: AdmissionQueueOptions;

  constructor(options: AdmissionQueueOptions) {
    const { concurrency, queueSize, waitMs } = options;
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error("concurrency must be a positive integer");
    }
    if (!Number.isInteger(queueSize) || queueSize < 0) {
      throw new Error("queueSize must be a non-negative integer");
    }
    if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error("waitMs must not be negative");
    this.options = options;
  }

  /** Tasks running and tasks waiting, for tests and metrics. */
  stats(): { active: number; waiting: number } {
    return { active: this.active, waiting: this.waiting.length };
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.options.concurrency) {
      this.active += 1;
    } else {
      await this.wait();
    }
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) {
        this.active -= 1;
      } else {
        // Hand the slot straight to the longest waiter.
        clearTimeout(next.timer);
        next.admit();
      }
    }
  }

  private wait(): Promise<void> {
    if (this.waiting.length >= this.options.queueSize) {
      return Promise.reject(new AdmissionRefusedError("queue_full"));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        admit: resolve,
        refuse: reject,
        timer: setTimeout(() => {
          const index = this.waiting.indexOf(waiter);
          if (index === -1) return;
          this.waiting.splice(index, 1);
          waiter.refuse(new AdmissionRefusedError("wait_timeout"));
        }, this.options.waitMs),
      };
      this.waiting.push(waiter);
    });
  }
}
