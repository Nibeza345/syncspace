import type { Metadata } from "next";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import NextLink from "next/link";

export const metadata: Metadata = { title: "Home" };

export default function HomePage() {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="sr-only">Home</h1>
      <EmptyState
        headingLevel={2}
        title="You are not in a workspace yet"
        description="When someone invites you to a workspace, it will appear here. Meanwhile, you can review your account."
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
          <Button asChild variant="secondary">
            <NextLink href="/settings/account">Account settings</NextLink>
          </Button>
        }
      />
    </div>
  );
}
