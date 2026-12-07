import { z } from "zod";

const checkStatus = z.enum(["ok", "fail"]);

/** Liveness: the process is running. */
export const livenessSchema = z.strictObject({ status: z.literal("ok") });

/**
 * Readiness: dependencies are reachable. Status words only — never versions,
 * hostnames or error text.
 */
export const readinessSchema = z.strictObject({
  status: z.enum(["ok", "unavailable"]),
  checks: z.record(z.string(), checkStatus),
});

export type Liveness = z.infer<typeof livenessSchema>;
export type Readiness = z.infer<typeof readinessSchema>;
