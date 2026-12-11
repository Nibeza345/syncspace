"use client";

import type { ConversationSummary } from "@syncspace/contracts";
import NextLink from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Skeleton } from "@/components/ui/feedback";
import { Tooltip } from "@/components/ui/tooltip";
import { CreateChannelDialog, NewDmDialog } from "./dialogs";
import { conversationPath, conversationTitle, formatCount } from "./names";
import { useMessaging, useMessagingStore } from "./provider";

function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" className="size-4" fill="none" aria-hidden="true">
      <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function BrowseIcon() {
  return (
    <svg viewBox="0 0 16 16" className="size-4" fill="none" aria-hidden="true">
      <circle cx="7" cy="7" r="4" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10 10 3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The count of unread messages, in the signal colour: something happened in
 * this conversation that the reader has not seen. Mentions get their own
 * badge with a different shape (outlined, with an @), so the two are told
 * apart without relying on colour.
 */
function UnreadBadges({ unread, mentions }: { unread: number; mentions: number }) {
  return (
    <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
      {mentions > 0 && (
        <span
          data-testid="mention-badge"
          className="inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-live px-1.5 text-xs font-semibold text-live"
        >
          @{formatCount(mentions)}
        </span>
      )}
      {unread > 0 && (
        <span
          data-testid="unread-badge"
          className="inline-flex h-5 min-w-5 items-center justify-center rounded-sm bg-live-soft px-1.5 text-xs font-semibold text-live"
        >
          {formatCount(unread)}
        </span>
      )}
    </span>
  );
}

function unreadLabel(unread: number, mentions: number): string {
  const parts: string[] = [];
  if (unread > 0) parts.push(unread === 1 ? "1 unread message" : `${unread} unread messages`);
  if (mentions > 0) parts.push(mentions === 1 ? "1 mention" : `${mentions} mentions`);
  return parts.join(", ");
}

function ConversationLink({
  href,
  title,
  prefix,
  summary,
}: {
  href: string;
  title: string;
  prefix: ReactNode;
  summary: ConversationSummary;
}) {
  const pathname = usePathname();
  const active = pathname === href;
  const { unreadCount, mentionCount } = summary;
  const unread = unreadCount > 0 || mentionCount > 0;
  return (
    <li>
      <NextLink
        href={href}
        prefetch={false}
        aria-current={active ? "page" : undefined}
        data-unread={unread ? "true" : undefined}
        className={cn(
          "flex h-8 items-center gap-2 rounded-md px-2 text-base",
          active ? "bg-hover text-ink" : "hover:bg-hover hover:text-ink",
          unread ? "font-semibold text-ink" : active ? "font-medium" : "text-ink-muted",
        )}
      >
        <span aria-hidden="true" className="w-3 shrink-0 text-center text-ink-subtle">
          {prefix}
        </span>
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {unread && <span className="sr-only">, {unreadLabel(unreadCount, mentionCount)}</span>}
        <UnreadBadges unread={unreadCount} mentions={mentionCount} />
      </NextLink>
    </li>
  );
}

function SectionHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex h-7 items-center justify-between gap-1 pr-0.5 pl-2">
      <h2 className="text-xs font-semibold tracking-wide text-ink-muted uppercase">{title}</h2>
      <div className="flex items-center">{children}</div>
    </div>
  );
}

/** The sidebar's two conversation sections: channels, then direct messages. */
export function ConversationSections({
  workspaceId,
  selfId,
  canCreateChannel,
  canBrowseChannels,
  canCreateDm,
}: {
  workspaceId: string;
  selfId: string;
  canCreateChannel: boolean;
  canBrowseChannels: boolean;
  canCreateDm: boolean;
}) {
  const snapshot = useMessaging();
  const store = useMessagingStore();
  const list = snapshot?.list ?? { status: "loading" as const, error: null, conversations: [] };
  const people = snapshot?.people ?? new Map();

  const channels = list.conversations
    .filter((summary) => summary.conversation.kind === "channel")
    .sort((a, b) => (a.conversation.name ?? "").localeCompare(b.conversation.name ?? ""));
  const directs = list.conversations
    .filter((summary) => summary.conversation.kind !== "channel")
    .map((summary) => ({
      summary,
      title: conversationTitle(summary.conversation, selfId, people),
    }))
    .sort((a, b) => a.title.localeCompare(b.title));

  const placeholder =
    list.status === "loading" ? (
      <div className="flex flex-col gap-1.5 px-2 py-1" role="status">
        <span className="sr-only">Loading conversations</span>
        <Skeleton className="h-5 w-3/4" />
        <Skeleton className="h-5 w-1/2" />
      </div>
    ) : list.status === "error" ? (
      <div className="flex flex-col items-start gap-1.5 px-2 py-1">
        <p className="text-sm text-ink-muted">{list.error ?? "Could not load conversations."}</p>
        <Button size="sm" onClick={() => store?.retryList()}>
          Try again
        </Button>
      </div>
    ) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
      <nav aria-label="Channels" className="flex flex-col gap-0.5">
        <SectionHeader title="Channels">
          {canBrowseChannels && (
            <Tooltip content="Browse channels">
              <Button asChild variant="ghost" size="icon">
                <NextLink
                  href={`/w/${workspaceId}/channels`}
                  prefetch={false}
                  aria-label="Browse channels"
                >
                  <BrowseIcon />
                </NextLink>
              </Button>
            </Tooltip>
          )}
          {canCreateChannel && (
            <CreateChannelDialog
              workspaceId={workspaceId}
              trigger={
                <Button variant="ghost" size="icon" aria-label="Create channel">
                  <PlusIcon />
                </Button>
              }
            />
          )}
        </SectionHeader>
        {placeholder ??
          (channels.length === 0 ? (
            <p className="px-2 text-sm text-ink-subtle">You are not in any channel yet.</p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {channels.map((summary) => (
                <ConversationLink
                  key={summary.conversation.id}
                  href={conversationPath(workspaceId, summary.conversation.id)}
                  title={summary.conversation.name ?? "channel"}
                  prefix={summary.conversation.visibility === "private" ? "•" : "#"}
                  summary={summary}
                />
              ))}
            </ul>
          ))}
      </nav>
      <nav aria-label="Direct messages" className="flex flex-col gap-0.5">
        <SectionHeader title="Direct messages">
          {canCreateDm && (
            <NewDmDialog
              workspaceId={workspaceId}
              selfId={selfId}
              trigger={
                <Button variant="ghost" size="icon" aria-label="New message">
                  <PlusIcon />
                </Button>
              }
            />
          )}
        </SectionHeader>
        {list.status === "ready" &&
          (directs.length === 0 ? (
            <p className="px-2 text-sm text-ink-subtle">No direct messages yet.</p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {directs.map(({ summary, title }) => (
                <ConversationLink
                  key={summary.conversation.id}
                  href={conversationPath(workspaceId, summary.conversation.id)}
                  title={title}
                  prefix="@"
                  summary={summary}
                />
              ))}
            </ul>
          ))}
      </nav>
    </div>
  );
}
