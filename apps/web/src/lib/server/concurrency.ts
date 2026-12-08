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
