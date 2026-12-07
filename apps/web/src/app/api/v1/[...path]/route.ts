import { HttpError, toErrorResponse, withRequestContext } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Unknown `/api/v1` paths answer with the JSON envelope, not an HTML page. */
function notFound(request: Request): Promise<Response> {
  return withRequestContext(request, async (requestId) =>
    toErrorResponse(requestId, new HttpError("NOT_FOUND", "Not found.")),
  );
}

export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
