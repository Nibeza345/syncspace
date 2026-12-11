"use client";

import { conversationSummaryResponseSchema, type Message } from "@syncspace/contracts";
import NextLink from "next/link";
import { useCallback, useMemo, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, Skeleton } from "@/components/ui/feedback";
import { useToast } from "@/components/ui/toast";
import { callApi } from "../api-client";
import { ConfirmDialog } from "../tenancy/dialogs";
import { ChannelSettingsDialog } from "./channel-settings";
import { Composer } from "./composer";
import { explainChannelError } from "./dialogs";
import { MessageList } from "./message-list";
import { conversationTitle, LAST_CONVERSATION_COOKIE, rememberConversation } from "./names";
import { useMessaging, useMessagingStore } from "./provider";
import { messagesOf } from "./reducer";
import type { Draft } from "./store";

function readCookie(name: string): string | undefined {
  const prefix = `${name}=`;
  return document.cookie
    .split("; ")
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
}

function LoadingView() {
  return (
    <div className="flex min-h-0 flex-1 flex-col" role="status">
      <span className="sr-only">Loading conversation</span>
      <div className="flex h-14 items-center border-b border-border px-3 sm:px-4">
        <Skeleton className="h-5 w-40" />
      </div>
      <div className="flex flex-1 flex-col justify-end gap-4 p-4">
        <Skeleton className="h-10 w-2/3" />
        <Skeleton className="h-10 w-1/2" />
        <Skeleton className="h-10 w-3/5" />
      </div>
    </div>
  );
}

/**
 * One conversation: header, message list and message box. What the reader
 * may do comes from the API (`permissions`), and when access ends the view
 * is replaced by a neutral state that says nothing about why.
 */
export function ConversationView({
  workspaceId,
  conversationId,
}: {
  workspaceId: string;
  conversationId: string;
}) {
  const store = useMessagingStore();
  const snapshot = useMessaging();
  const toast = useToast();
  const [editingId, setEditingId] = useState<string | null>(null);
  /** Counts the inline edits that ended: focus goes back to the composer. */
  const [editsEnded, setEditsEnded] = useState(0);
  const changeEditing = useCallback((id: string | null) => {
    setEditingId(id);
    if (id === null) setEditsEnded((count) => count + 1);
  }, []);
  const [deleting, setDeleting] = useState<Message | null>(null);
  const [joining, setJoining] = useState(false);

  useEffect(() => {
    if (store === null) return;
    store.openRoom(conversationId);
    return () => store.closeRoom(conversationId);
  }, [store, conversationId]);

  useEffect(() => setEditingId(null), [conversationId]);

  const room = snapshot?.room?.conversationId === conversationId ? snapshot.room : null;
  const status = room?.status ?? "loading";
  const detail = room?.detail ?? null;
  const selfId = snapshot?.selfId ?? "";
  const people = snapshot?.people;
  const title =
    detail === null || people === undefined
      ? null
      : conversationTitle(detail.conversation, selfId, people);
  const isChannel = detail?.conversation.kind === "channel";

  // Remember where the reader was, for the next visit to this workspace. IDs only.
  useEffect(() => {
    if (status !== "ready") return;
    const value = rememberConversation(
      readCookie(LAST_CONVERSATION_COOKIE),
      workspaceId,
      conversationId,
    );
    document.cookie = `${LAST_CONVERSATION_COOKIE}=${value}; Path=/; Max-Age=31536000; SameSite=Lax`;
  }, [status, workspaceId, conversationId]);

  useEffect(() => {
    if (title === null) return;
    const previous = document.title;
    document.title = `${isChannel ? "#" : ""}${title} · SyncSpace`;
    return () => {
      document.title = previous;
    };
  }, [title, isChannel]);

  const loadDraft = useCallback(
    (id: string): Draft => store?.getDraft(id) ?? { text: "", mentions: [] },
    [store],
  );
  const saveDraft = useCallback((id: string, draft: Draft) => store?.setDraft(id, draft), [store]);
  const onReading = useCallback(
    (reading: boolean, newest: number) => {
      store?.setReading(reading);
      if (reading && newest > 0) store?.markRead(newest);
    },
    [store],
  );
  const onSaveEdit = useCallback(
    async (messageId: string, body: string) =>
      store === null ? "This conversation is not open." : store.editMessage(messageId, body),
    [store],
  );
  const onLoadOlder = useCallback(() => void store?.loadOlder(), [store]);
  const onRetry = useCallback((id: string) => store?.retrySend(id), [store]);
  const onDiscard = useCallback((id: string) => store?.discardSend(id), [store]);

  // The server stores no mention of the author, so the author is not offered.
  const roomMembers = room?.members;
  const mentionable = useMemo(
    () => (roomMembers ?? []).filter((member) => member.id !== selfId),
    [roomMembers, selfId],
  );

  if (store === null || snapshot === null || room === null || status === "loading") {
    return <LoadingView />;
  }

  if (status === "gone") {
    return (
      <div className="flex flex-1 items-center justify-center p-6" data-testid="conversation-gone">
        <EmptyState
          headingLevel={1}
          title="This conversation is no longer available"
          description="It may have been deleted, or you may no longer have access to it."
          action={
            <Button asChild variant="secondary">
              <NextLink href={`/w/${workspaceId}/channels`} prefetch={false}>
                Browse channels
              </NextLink>
            </Button>
          }
        />
      </div>
    );
  }

  if (status === "error" || detail === null || title === null) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <EmptyState
          headingLevel={1}
          title="Could not load this conversation"
          description={room.error ?? "Something went wrong."}
          action={<Button onClick={() => store.retryRoom()}>Try again</Button>}
        />
      </div>
    );
  }

  const { conversation, permissions } = detail;
  const archived = conversation.archivedAt !== null;
  const messages = room.messages;

  function editLast() {
    const own = messagesOf(messages)
      .filter((message) => message.authorId === selfId && message.deletedAt === null)
      .at(-1);
    if (own !== undefined && permissions.includes("message.edit")) setEditingId(own.id);
  }

  async function join() {
    setJoining(true);
    const result = await callApi(`/api/v1/conversations/${conversationId}/join`, {
      method: "POST",
    });
    setJoining(false);
    if (!result.ok && result.error.code !== "ALREADY_MEMBER") {
      toast({
        title: "Could not join",
        description: explainChannelError(result.error),
        tone: "danger",
      });
      return;
    }
    if (result.ok) {
      const summary = conversationSummaryResponseSchema.safeParse(result.data);
      if (summary.success) store?.noteJoined(summary.data.data);
    }
    store?.refreshMembers();
  }

  const notice = archived ? (
    <p className="text-base text-ink-muted">
      This channel is archived. Its history can be read, and nobody can post in it.
    </p>
  ) : !detail.isMember && permissions.includes("channel.join") ? (
    <div className="flex flex-wrap items-center gap-3">
      <p className="text-base text-ink-muted">
        You are previewing <span className="font-medium text-ink">#{conversation.name}</span>.
      </p>
      <Button variant="primary" loading={joining} onClick={() => void join()}>
        Join channel
      </Button>
    </div>
  ) : !permissions.includes("message.send") ? (
    <p className="text-base text-ink-muted">You cannot post in this conversation.</p>
  ) : undefined;

  const memberLabel = detail.memberCount === 1 ? "1 member" : `${detail.memberCount} members`;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="conversation">
      <header className="flex min-h-14 items-center gap-3 border-b border-border px-3 py-2 sm:px-4">
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 className="flex items-center gap-2 text-md font-semibold">
            <span className="truncate">
              {isChannel && (
                <span aria-hidden="true" className="text-ink-subtle">
                  {conversation.visibility === "private" ? "• " : "# "}
                </span>
              )}
              {title}
            </span>
            {isChannel && conversation.visibility === "private" && <Badge>Private</Badge>}
            {archived && <Badge tone="warning">Archived</Badge>}
          </h1>
          {conversation.topic !== null && conversation.topic !== "" && (
            <p className="truncate text-sm text-ink-muted" data-testid="conversation-topic">
              {conversation.topic}
            </p>
          )}
        </div>
        {isChannel ? (
          <ChannelSettingsDialog
            detail={detail}
            members={room.members}
            selfId={selfId}
            workspaceId={workspaceId}
            trigger={
              <Button size="sm" aria-label={`${memberLabel}. Channel settings`}>
                <span data-testid="member-count">{memberLabel}</span>
              </Button>
            }
          />
        ) : (
          <span className="shrink-0 text-sm text-ink-muted" data-testid="member-count">
            {memberLabel}
          </span>
        )}
      </header>
      <MessageList
        conversationId={conversationId}
        state={messages}
        people={snapshot.people}
        selfId={selfId}
        permissions={permissions}
        openedReadSequence={room.openedReadSequence}
        loadingOlder={room.loadingOlder}
        editingId={editingId}
        onEditingChange={changeEditing}
        onLoadOlder={onLoadOlder}
        onSaveEdit={onSaveEdit}
        onDelete={setDeleting}
        onRetry={onRetry}
        onDiscard={onDiscard}
        onReading={onReading}
        emptyState={
          <div className="flex h-full items-center justify-center p-6">
            <EmptyState
              headingLevel={2}
              title="No messages yet"
              description={
                notice === undefined
                  ? "Write the first one below."
                  : "Nothing has been written here."
              }
            />
          </div>
        }
      />
      <Composer
        conversationId={conversationId}
        placeholder={isChannel ? `Message #${title}` : `Message ${title}`}
        members={mentionable}
        loadDraft={loadDraft}
        saveDraft={saveDraft}
        onSend={(body) => store.send(body)}
        onEditLast={editLast}
        focusSignal={editsEnded}
        {...(notice === undefined ? {} : { notice })}
      />
      {deleting !== null && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setDeleting(null);
          }}
          title="Delete this message?"
          description="It is replaced by a note that a message was deleted. This cannot be undone."
          confirmLabel="Delete message"
          tone="danger"
          onConfirm={async () => {
            const failure = await store.deleteMessage(deleting.id);
            if (failure !== null) {
              toast({ title: "Could not delete", description: failure, tone: "danger" });
            }
            return true;
          }}
        />
      )}
    </div>
  );
}
