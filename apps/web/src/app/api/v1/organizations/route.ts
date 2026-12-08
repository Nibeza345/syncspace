import {
  createOrganizationRequestSchema,
  createOrganizationResponseSchema,
} from "@syncspace/contracts";
import { createOrganization } from "@syncspace/core";
import { apiRoute } from "@/lib/server/api";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** `POST /organizations` (`org.create`): organization and first workspace. */
export const POST = apiRoute({ rateLimit: "admin" }, async ({ request, service }) => {
  const input = await readJson(request, createOrganizationRequestSchema);
  const data = await createOrganization(service, input);
  return { status: 201, body: createOrganizationResponseSchema.parse({ data }) };
});
