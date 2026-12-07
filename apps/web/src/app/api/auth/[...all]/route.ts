import { authRouteHandler } from "@/lib/server/auth-routes";

export const dynamic = "force-dynamic";

// Better Auth is mounted here (API.md §3). Every method goes through the
// SyncSpace front door, which allows only the documented endpoints.
export const GET = authRouteHandler;
export const POST = authRouteHandler;
export const PUT = authRouteHandler;
export const PATCH = authRouteHandler;
export const DELETE = authRouteHandler;
