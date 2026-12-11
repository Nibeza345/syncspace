import { describe, expect, it } from "vitest";
import { AdmissionQueue, AdmissionRefusedError, Semaphore } from "../src/lib/server/concurrency";

describe("Semaphore", () => {
  it("never runs more than the limit at once and runs every task", async () => {
    const gate = new Semaphore(4);
    let running = 0;
    let peak = 0;
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        gate.run(async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 5));
          running -= 1;
          return i;
        }),
      ),
    );
    expect(peak).toBe(4);
    expect(results).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it("releases the slot when a task fails", async () => {
    const gate = new Semaphore(1);
    await expect(gate.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await gate.run(async () => "next")).toBe("next");
  });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("AdmissionQueue", () => {
  it("runs at most `concurrency` tasks, in arrival order, and all of them when the queue is big enough", async () => {
    const queue = new AdmissionQueue({ concurrency: 3, queueSize: 50, waitMs: 5000 });
    let running = 0;
    let peak = 0;
    const started: number[] = [];
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        queue.run(async () => {
          started.push(i);
          running += 1;
          peak = Math.max(peak, running);
          await sleep(2);
          running -= 1;
          return i;
        }),
      ),
    );
    expect(peak).toBe(3);
    expect(started).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(results).toEqual(started);
    expect(queue.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it("refuses at once when the queue is full, without starting the task", async () => {
    const queue = new AdmissionQueue({ concurrency: 1, queueSize: 2, waitMs: 5000 });
    let release = (): void => undefined;
    const blocker = queue.run(() => new Promise<void>((resolve) => (release = resolve)));
    const waiting = [queue.run(async () => "a"), queue.run(async () => "b")];
    let ran = false;
    await expect(
      queue.run(async () => {
        ran = true;
      }),
    ).rejects.toMatchObject({ name: "AdmissionRefusedError", reason: "queue_full" });
    expect(ran).toBe(false);
    expect(queue.stats()).toEqual({ active: 1, waiting: 2 });
    release();
    await blocker;
    expect(await Promise.all(waiting)).toEqual(["a", "b"]);
    expect(queue.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it("refuses a task that waited longer than waitMs, and the slot still goes to later tasks", async () => {
    const queue = new AdmissionQueue({ concurrency: 1, queueSize: 5, waitMs: 20 });
    let release = (): void => undefined;
    const blocker = queue.run(() => new Promise<void>((resolve) => (release = resolve)));
    let ran = false;
    const late = queue.run(async () => {
      ran = true;
    });
    await expect(late).rejects.toBeInstanceOf(AdmissionRefusedError);
    await expect(late).rejects.toMatchObject({ reason: "wait_timeout" });
    expect(ran).toBe(false);
    expect(queue.stats()).toEqual({ active: 1, waiting: 0 });
    release();
    await blocker;
    expect(await queue.run(async () => "after")).toBe("after");
  });

  it("releases the slot when a task fails", async () => {
    const queue = new AdmissionQueue({ concurrency: 1, queueSize: 1, waitMs: 1000 });
    await expect(queue.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await queue.run(async () => "next")).toBe("next");
    expect(queue.stats()).toEqual({ active: 0, waiting: 0 });
  });

  it("rejects nonsensical options", () => {
    expect(() => new AdmissionQueue({ concurrency: 0, queueSize: 1, waitMs: 1 })).toThrow();
    expect(() => new AdmissionQueue({ concurrency: 1, queueSize: -1, waitMs: 1 })).toThrow();
    expect(() => new AdmissionQueue({ concurrency: 1, queueSize: 1, waitMs: -1 })).toThrow();
  });
});
