import { livenessResponse } from "@/lib/server/readiness";

export const dynamic = "force-dynamic";

export function GET(): Response {
  return livenessResponse();
}
