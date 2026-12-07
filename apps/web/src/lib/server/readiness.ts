import type { Readiness } from "@syncspace/contracts";
import { runReadinessChecks, type HealthCheck } from "@syncspace/observability";

const NO_STORE = { "cache-control": "no-store" } as const;

export function livenessResponse(): Response {
  return Response.json({ status: "ok" }, { status: 200, headers: NO_STORE });
}

/**
 * 200 when every dependency answers, 503 otherwise. The body carries status
 * words only: no versions, hostnames or error text.
 */
export async function readinessResponse(checks: Record<string, HealthCheck>): Promise<Response> {
  const result: Readiness = await runReadinessChecks(checks);
  return Response.json(result, { status: result.status === "ok" ? 200 : 503, headers: NO_STORE });
}

export function unavailableResponse(): Response {
  const body: Readiness = { status: "unavailable", checks: {} };
  return Response.json(body, { status: 503, headers: NO_STORE });
}
