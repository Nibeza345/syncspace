import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSession, type CurrentSession } from "./session";

/**
 * Session lookups for server components. Pages cannot set cookies, so a
 * sliding-expiry renewal happens on the next API call instead.
 */

export async function pageSession(): Promise<CurrentSession | null> {
  return getSession(new Headers(await headers()));
}

/** The session, or a redirect to the sign-in page. */
export async function requirePageSession(): Promise<CurrentSession> {
  const current = await pageSession();
  if (current === null) redirect("/sign-in");
  return current;
}

/** For the sign-in and sign-up pages: a signed-in visitor goes to the app. */
export async function redirectIfSignedIn(): Promise<void> {
  if ((await pageSession()) !== null) redirect("/home");
}
