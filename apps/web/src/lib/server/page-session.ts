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

/** Pages sign-in and sign-up may return to (no credential is ever in the URL). */
const NEXT_PATHS = ["/invite"];

/**
 * For the sign-in and sign-up pages: a signed-in visitor goes to the allowed
 * `next` page, else to the app.
 */
export async function redirectIfSignedIn(next?: string | string[]): Promise<void> {
  if ((await pageSession()) === null) return;
  const target = typeof next === "string" && NEXT_PATHS.includes(next) ? next : "/home";
  redirect(target);
}
