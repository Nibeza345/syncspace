import { listMyTenancy } from "@syncspace/core";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import NextLink from "next/link";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import { LAST_WORKSPACE_COOKIE, pageService } from "@/lib/server/tenancy-pages";

export const metadata: Metadata = { title: "Home" };

/**
 * Where a signed-in user lands: the last workspace they used (remembered in
 * a cookie, re-checked against their memberships), else their first, else
 * the invitation to create an organization.
 */
export default async function HomePage() {
  const { service } = await pageService();
  const { workspaces } = await listMyTenancy(service);
  if (workspaces.length > 0) {
    const last = (await cookies()).get(LAST_WORKSPACE_COOKIE)?.value;
    const target = workspaces.find((workspace) => workspace.id === last) ?? workspaces[0];
    if (target !== undefined) redirect(`/w/${target.id}`);
  }
  return (
    <div className="flex flex-col gap-6">
      <h1 className="sr-only">Home</h1>
      <EmptyState
        headingLevel={2}
        title="You are not in a workspace yet"
        description="Create an organization to get a workspace for your team, or ask a teammate to invite you to theirs."
        icon={
          <svg viewBox="0 0 24 24" className="size-8" fill="none">
            <rect
              x="3"
              y="3"
              width="13"
              height="13"
              rx="2.5"
              stroke="currentColor"
              strokeWidth="1.5"
            />
            <rect
              x="8"
              y="8"
              width="13"
              height="13"
              rx="2.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeDasharray="3 2"
            />
          </svg>
        }
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button asChild variant="primary">
              <NextLink href="/onboarding">Create an organization</NextLink>
            </Button>
            <Button asChild variant="secondary">
              <NextLink href="/settings/account">Account settings</NextLink>
            </Button>
          </div>
        }
      />
    </div>
  );
}
