import {
  type MeResponse,
  updateMeRequestSchema,
  updateMeResponseSchema,
  meResponseSchema,
} from "@syncspace/contracts";
import { apiRoute, authorize } from "@/lib/server/api";
import { getAuth } from "@/lib/server/auth";
import { readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** `GET /api/v1/me` (API.md §4.1). Organizations and workspaces arrive in M2. */
export const GET = apiRoute({ rateLimit: "read" }, async ({ current }) => {
  authorize(current, "account.read", current.user.id);
  const body: MeResponse = meResponseSchema.parse({
    data: { user: current.user, organizations: [], workspaces: [] },
  });
  return { body };
});

/** `PATCH /api/v1/me`: the display name is the only editable field. */
export const PATCH = apiRoute({ rateLimit: "write" }, async ({ request, current }) => {
  authorize(current, "account.update", current.user.id);
  const { name } = await readJson(request, updateMeRequestSchema);
  await getAuth().api.updateUser({ headers: request.headers, body: { name } });
  const { id, image } = current.user;
  return { body: updateMeResponseSchema.parse({ data: { id, name, image } }) };
});
