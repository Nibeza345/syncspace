import { slugAvailabilityQuerySchema, slugAvailabilityResponseSchema } from "@syncspace/contracts";
import { organizationSlugAvailability } from "@syncspace/core";
import { apiRoute, readQuery } from "@/lib/server/api";

export const dynamic = "force-dynamic";

/** `GET /organizations/slug-availability?slug=` (`org.create`): onboarding feedback. */
export const GET = apiRoute({ rateLimit: "read" }, async ({ request, service }) => {
  const { slug } = readQuery(request, slugAvailabilityQuerySchema);
  const data = await organizationSlugAvailability(service, slug);
  return { body: slugAvailabilityResponseSchema.parse({ data }) };
});
