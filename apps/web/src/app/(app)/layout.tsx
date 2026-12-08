import type { ReactNode } from "react";
import { requirePageSession } from "@/lib/server/page-session";

// Authenticated pages are rendered per request from the session and never
// cached (ARCHITECTURE §10). Signed-out visitors go to the sign-in page.
export const dynamic = "force-dynamic";

export default async function AuthenticatedLayout({ children }: { children: ReactNode }) {
  await requirePageSession();
  return children;
}
