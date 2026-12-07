import type { ReactNode } from "react";
import { AppShell } from "@/features/shell/app-shell";
import { requirePageSession } from "@/lib/server/page-session";

// Authenticated pages are rendered per request from the session and never
// cached (ARCHITECTURE §10).
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const { user } = await requirePageSession();
  return (
    <AppShell user={{ name: user.name, email: user.email, image: user.image }}>{children}</AppShell>
  );
}
