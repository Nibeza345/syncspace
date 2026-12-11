"use client";

import NextLink from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/components/ui/cn";

/**
 * The Members and Invitations tabs: two links styled as tabs (each is its
 * own page, so the browser's back button and links work as expected).
 */
export function PeopleTabs({
  workspaceId,
  showInvitations,
}: {
  workspaceId: string;
  showInvitations: boolean;
}) {
  const pathname = usePathname();
  const tabs = [
    { href: `/w/${workspaceId}/members`, label: "Members" },
    ...(showInvitations ? [{ href: `/w/${workspaceId}/invitations`, label: "Invitations" }] : []),
  ];
  if (tabs.length < 2) return null;
  return (
    <nav aria-label="People" className="flex gap-1 border-b border-border">
      {tabs.map((tab) => {
        const active = pathname === tab.href;
        return (
          <NextLink
            key={tab.href}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-base",
              active
                ? "border-ink font-medium text-ink"
                : "border-transparent text-ink-muted hover:text-ink",
            )}
          >
            {tab.label}
          </NextLink>
        );
      })}
    </nav>
  );
}
