import type { Metadata } from "next";
import { headers } from "next/headers";
import { INVITE_FRAGMENT_SCRIPT } from "@/features/invitations/fragment-script";
import { InviteFlow } from "@/features/invitations/invite-flow";
import { pageSession } from "@/lib/server/page-session";

export const metadata: Metadata = {
  title: "Invitation",
  // The page itself holds nothing secret, but it is not for search engines.
  robots: { index: false },
};

/**
 * `/invite#<credential>`: public, so a signed-out visitor can be sent to
 * sign-in or sign-up and come back. The server never sees the fragment; an
 * inline script with the request's CSP nonce strips it before hydration.
 */
export default async function InvitePage() {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const signedIn = (await pageSession()) !== null;
  return (
    <>
      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: INVITE_FRAGMENT_SCRIPT }} />
      <InviteFlow signedIn={signedIn} />
    </>
  );
}
