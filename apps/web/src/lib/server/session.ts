import { getAuth } from "./auth";
import { HttpError } from "./http";

/**
 * The only way route handlers and server components obtain the signed-in
 * user. Everything else goes through this module, never through Better Auth
 * directly.
 */

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

export interface CurrentSession {
  user: SessionUser;
  session: { id: string; expiresAt: Date };
  /**
   * `Set-Cookie` values to forward: when the sliding expiry was extended on
   * this request, Better Auth re-issues the cookie with the new lifetime.
   */
  setCookies: string[];
}

/** The session for these request headers, or `null` when there is none. */
export async function getSession(headers: Headers): Promise<CurrentSession | null> {
  const { headers: responseHeaders, response } = await getAuth().api.getSession({
    headers,
    returnHeaders: true,
  });
  if (response === null) return null;
  const { user, session } = response;
  return {
    user: { id: user.id, name: user.name, email: user.email, image: user.image ?? null },
    session: { id: session.id, expiresAt: new Date(session.expiresAt) },
    setCookies: responseHeaders.getSetCookie(),
  };
}

/** The current session, or `401 UNAUTHENTICATED`. */
export async function requireSession(request: Request): Promise<CurrentSession> {
  const current = await getSession(request.headers);
  if (current === null) {
    throw new HttpError("UNAUTHENTICATED", "Sign in to continue.");
  }
  return current;
}
