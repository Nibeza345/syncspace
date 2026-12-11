import { issueTicket } from "@syncspace/bus";
import { ticketRequestSchema, ticketResponseSchema } from "@syncspace/contracts";
import { apiRoute, authorize } from "@/lib/server/api";
import { HttpError, readJson } from "@/lib/server/http";
import { getServerResources } from "@/lib/server/resources";

export const dynamic = "force-dynamic";

/**
 * `POST /realtime/tickets` (`realtime.connect`, API.md §4.9): exchanges the
 * caller's session for a single-use, 30-second connection ticket
 * (REALTIME_PROTOCOL §2, ADR 0008). Redis holds only the ticket's SHA-256;
 * the ticket itself exists in this response and nowhere else. `503
 * UNAVAILABLE` when Redis cannot store it.
 */
export const POST = apiRoute({ rateLimit: "ticket" }, async ({ request, current }) => {
  authorize(current, "realtime.connect", current.user.id);
  const { audience } = await readJson(request, ticketRequestSchema);
  const { redis, env, logger } = getServerResources();
  let issued;
  try {
    issued = await issueTicket(redis, {
      userId: current.user.id,
      sessionId: current.session.id,
      audience,
    });
  } catch (error) {
    logger.warn({ err: error }, "ticket store unavailable");
    throw new HttpError("UNAVAILABLE", "Realtime connections are unavailable right now.");
  }
  return {
    status: 201,
    body: ticketResponseSchema.parse({
      data: {
        ticket: issued.ticket,
        expiresAt: issued.expiresAt.toISOString(),
        url: env.REALTIME_URL,
      },
    }),
  };
});
