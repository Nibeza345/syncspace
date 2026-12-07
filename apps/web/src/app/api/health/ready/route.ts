import { pingRedis } from "@syncspace/bus";
import { pingDatabase } from "@syncspace/db";
import { readinessResponse, unavailableResponse } from "@/lib/server/readiness";
import { getServerResources } from "@/lib/server/resources";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  let resources;
  try {
    resources = getServerResources();
  } catch {
    return unavailableResponse();
  }
  const { pool, redis } = resources;
  return readinessResponse({
    postgres: () => pingDatabase(pool),
    redis: () => pingRedis(redis),
  });
}
