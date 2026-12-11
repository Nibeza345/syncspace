"use client";

import type { ConversationPermission, Message, User } from "@syncspace/contracts";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/feedback";
import { isComposing, TEXTAREA_CLASS, useAutoHeight } from "./composer";
import { MessageBody } from "./markdown-view";
import { toDisplay, toWire } from "./mentions";
import { nameIn } from "./names";
import { type ConversationState, messagesOf, type PendingMessage } from "./reducer";

/** At most this many message rows are in the DOM, whatever is loaded. */
export const DOM_MESSAGE_LIMIT = 500;
/** How far the window moves when the reader reaches its edge. */
const WINDOW_STEP = 200;
/** Messages by one author within this time share a header. */
const GROUP_WINDOW_MS = 5 * 60_000;
/** Within this distance of the end, the reader counts as "at the bottom". */
const BOTTOM_SLACK_PX = 48;
const TOP_TRIGGER_PX = 240;

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  month: "long",
  day: "numeric",
});
const dayWithYearFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
});
const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" });

const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;

/** "Today", "Yesterday" or the date, in the reader's own time zone. */
export function dayLabel(date: Date, now: Date): string {
  const startOf = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(date)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return (date.getFullYear() === now.getFullYear() ? dayFormat : dayWithYearFormat).format(date);
}

type Item =
  | { kind: "day"; key: string; label: string }
  | { kind: "new"; key: string }
  | { kind: "message"; key: string; message: Message; header: boolean }
  | { kind: "pending"; key: string; pending: PendingMessage; header: boolean };

/** Lays out the visible messages: day separators, the read divider, and author grouping. */
export function layoutMessages(
  messages: readonly Message[],
  pending: readonly PendingMessage[],
  options: { selfId: string; dividerAfter: number | null; now: Date },
): Item[] {
  const items: Item[] = [];
  let previousDay = "";
  let previousAuthor: string | null = null;
  let previousTime = 0;
  let dividerPlaced = options.dividerAfter === null;
  const place = (authorId: string, at: Date): boolean => {
    const day = dayKey(at);
    if (day !== previousDay) {
      items.push({ kind: "day", key: `day-${day}`, label: dayLabel(at, options.now) });
      previousDay = day;
      previousAuthor = null;
    }
    const header = previousAuthor !== authorId || at.getTime() - previousTime > GROUP_WINDOW_MS;
    previousAuthor = authorId;
    previousTime = at.getTime();
    return header;
  };
  for (const message of messages) {
    if (
      !dividerPlaced &&
      options.dividerAfter !== null &&
      message.sequence > options.dividerAfter &&
      message.authorId !== options.selfId
    ) {
      // Only when something older is on screen above it; otherwise everything is new.
      if (items.length > 0) {
        items.push({ kind: "new", key: "new-messages" });
        previousAuthor = null;
      }
      dividerPlaced = true;
    }
    const header = place(message.authorId, new Date(message.createdAt));
    items.push({ kind: "message", key: message.id, message, header });
    // A tombstone breaks a group: the next message shows its author again.
    if (message.deletedAt !== null) previousAuthor = null;
  }
  for (const entry of pending) {
    const header = place(options.selfId, new Date(entry.createdAt));
    items.push({
      kind: "pending",
      key: `pending-${entry.clientMessageId}`,
      pending: entry,
      header,
    });
  }
  return items;
}

function Separator({ children, tone }: { children: ReactNode; tone: "day" | "new" }) {
  return (
    <div
      role="separator"
      className={cn(
        "flex items-center gap-3 px-3 py-2 text-xs font-semibold sm:px-4",
        tone === "new" ? "text-live" : "text-ink-muted",
      )}
    >
      <span className={cn("h-px flex-1", tone === "new" ? "bg-live" : "bg-border")} />
      <span>{children}</span>
      <span className={cn("h-px flex-1", tone === "new" ? "bg-live" : "bg-border")} />
    </div>
  );
}

function EditForm({
  initial,
  onSave,
  onCancel,
}: {
  initial: { text: string; pairs: [string, string][] };
  onSave: (body: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initial.text);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useAutoHeight(text);

  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, [ref]);

  async function save() {
    const body = toWire(text, initial.pairs).trim();
    if (body === "") {
      setError("A message cannot be empty. Delete it instead.");
      return;
    }
    if (body.length > 4000) {
      setError("Use at most 4,000 characters.");
      return;
    }
    setPending(true);
    setError(null);
    const failure = await onSave(body);
    setPending(false);
    if (failure !== null) setError(failure);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void save();
    }
  }

  return (
    <form
      className="flex flex-col gap-1.5 py-1"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <textarea
        ref={ref}
        rows={1}
        value={text}
        aria-label="Edit message"
        aria-invalid={error !== null || undefined}
        className={TEXTAREA_CLASS}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
      />
      {error !== null && (
        <p role="alert" className="text-sm font-medium text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" variant="primary" loading={pending}>
          Save
        </Button>
        <Button size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <span className="text-xs text-ink-subtle">Enter to save, Escape to cancel.</span>
      </div>
    </form>
  );
}

function RowFrame({
  header,
  author,
  image,
  at,
  meta,
  children,
  actions,
  rowKey,
  testId,
}: {
  header: boolean;
  author: string;
  image: string | null;
  at: Date;
  meta?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  rowKey: string;
  testId: string;
}) {
  return (
    <div
      data-row={rowKey}
      data-testid={testId}
      className={cn(
        "group relative flex gap-3 px-3 hover:bg-hover sm:px-4",
        header ? "pt-2 pb-0.5" : "py-0.5",
      )}
    >
      <div className="w-8 shrink-0">
        {header && <Avatar name={author} src={image} decorative />}
      </div>
      <div className="min-w-0 flex-1">
        {header ? (
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="font-semibold text-ink">{author}</span>
            <time
              dateTime={at.toISOString()}
              title={fullFormat.format(at)}
              className="text-xs text-ink-subtle"
            >
              {timeFormat.format(at)}
            </time>
            {meta}
          </div>
        ) : (
          // Grouped under the header above: the time is still there for assistive technology.
          <span className="sr-only">
            {author}, {timeFormat.format(at)}
          </span>
        )}
        {children}
      </div>
      {actions}
    </div>
  );
}

interface MessageRowProps {
  message: Message;
  header: boolean;
  author: string;
  image: string | null;
  people: ReadonlyMap<string, User>;
  selfId: string;
  canEdit: boolean;
  canDelete: boolean;
  editing: boolean;
  onStartEdit: (messageId: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (messageId: string, body: string) => Promise<string | null>;
  onDelete: (message: Message) => void;
}

const MessageRow = memo(function MessageRow({
  message,
  header,
  author,
  image,
  people,
  selfId,
  canEdit,
  canDelete,
  editing,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onDelete,
}: MessageRowProps) {
  const at = new Date(message.createdAt);
  const deleted = message.deletedAt !== null;
  const nameOf = useCallback((id: string) => nameIn(people, id), [people]);
  const hasActions = !deleted && (canEdit || canDelete) && !editing;
  return (
    <RowFrame
      rowKey={message.id}
      testId="message"
      header={header}
      author={author}
      image={image}
      at={at}
      actions={
        hasActions ? (
          <div className="absolute top-0 right-2 opacity-60 focus-within:opacity-100 has-[[data-state=open]]:opacity-100 md:opacity-0 md:group-hover:opacity-100">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="secondary"
                  size="icon"
                  aria-label={`Actions for message from ${author} at ${timeFormat.format(at)}`}
                >
                  <svg
                    viewBox="0 0 16 16"
                    className="size-4"
                    fill="currentColor"
                    aria-hidden="true"
                  >
                    <circle cx="3.5" cy="8" r="1.25" />
                    <circle cx="8" cy="8" r="1.25" />
                    <circle cx="12.5" cy="8" r="1.25" />
                  </svg>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                {canEdit && (
                  <DropdownMenuItem onSelect={() => onStartEdit(message.id)}>
                    Edit message
                  </DropdownMenuItem>
                )}
                {canDelete && (
                  <DropdownMenuItem tone="danger" onSelect={() => onDelete(message)}>
                    Delete message…
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : undefined
      }
    >
      {deleted ? (
        <p className="text-ink-subtle italic" data-testid="tombstone">
          This message was deleted.
        </p>
      ) : editing ? (
        <EditForm
          initial={toDisplay(message.body, message.mentions, people)}
          onSave={(body) => onSaveEdit(message.id, body)}
          onCancel={onCancelEdit}
        />
      ) : (
        <div data-message-body className="text-ink">
          <MessageBody
            body={message.body}
            mentions={message.mentions}
            nameOf={nameOf}
            selfId={selfId}
          />
          {message.editedAt !== null && (
            <span
              className="text-xs text-ink-subtle"
              title={`Edited ${fullFormat.format(new Date(message.editedAt))}`}
              data-testid="edited-mark"
            >
              (edited)
            </span>
          )}
        </div>
      )}
    </RowFrame>
  );
});

const PendingRow = memo(function PendingRow({
  pending,
  header,
  author,
  image,
  onRetry,
  onDiscard,
}: {
  pending: PendingMessage;
  header: boolean;
  author: string;
  image: string | null;
  onRetry: (clientMessageId: string) => void;
  onDiscard: (clientMessageId: string) => void;
}) {
  const failed = pending.status === "failed";
  const noName = useCallback(() => "", []);
  return (
    <RowFrame
      rowKey={`pending-${pending.clientMessageId}`}
      testId="pending-message"
      header={header}
      author={author}
      image={image}
      at={new Date(pending.createdAt)}
    >
      <div
        data-message-body
        data-status={pending.status}
        className={failed ? "text-ink" : "text-ink-muted"}
      >
        {/* Mentions show as typed until the server has stored them. */}
        <MessageBody body={pending.body} mentions={[]} nameOf={noName} />
      </div>
      {failed ? (
        <div className="flex flex-wrap items-center gap-2 pb-1">
          <span className="text-sm font-medium text-danger">
            Not sent. {pending.error ?? "Something went wrong."}
          </span>
          <Button size="sm" onClick={() => onRetry(pending.clientMessageId)}>
            Retry
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onDiscard(pending.clientMessageId)}>
            Discard
          </Button>
        </div>
      ) : (
        <span className="text-xs text-ink-subtle">Sending…</span>
      )}
    </RowFrame>
  );
});

export interface MessageListProps {
  conversationId: string;
  state: ConversationState;
  people: ReadonlyMap<string, User>;
  selfId: string;
  permissions: readonly ConversationPermission[];
  /** The read position when the conversation was opened, or `null` (not a member). */
  openedReadSequence: number | null;
  loadingOlder: boolean;
  editingId: string | null;
  onEditingChange: (messageId: string | null) => void;
  onLoadOlder: () => void;
  onSaveEdit: (messageId: string, body: string) => Promise<string | null>;
  onDelete: (message: Message) => void;
  onRetry: (clientMessageId: string) => void;
  onDiscard: (clientMessageId: string) => void;
  /** Whether the newest message is on screen in a focused tab, and its sequence. */
  onReading: (reading: boolean, newestSequence: number) => void;
  emptyState: ReactNode;
}

/**
 * The message list: a log region that announces new messages politely and
 * never takes focus. It keeps at most 500 message rows in the DOM, loads
 * older pages when the reader scrolls up without moving what they are
 * reading, and follows new messages only while the reader is at the bottom.
 */
export function MessageList({
  conversationId,
  state,
  people,
  selfId,
  permissions,
  openedReadSequence,
  loadingOlder,
  editingId,
  onEditingChange,
  onLoadOlder,
  onSaveEdit,
  onDelete,
  onRetry,
  onDiscard,
  onReading,
  emptyState,
}: MessageListProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  /** `null`: the window ends at the newest message. Otherwise: the last sequence shown. */
  const [endSequence, setEndSequence] = useState<number | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [focused, setFocused] = useState(true);
  const stickRef = useRef(true);
  const anchorRef = useRef<{ key: string; top: number } | null>(null);
  const positionedRef = useRef(false);
  /** The conversation the scroll position belongs to. */
  const shownRef = useRef(conversationId);
  /** The newest sequence when the reader left the bottom: anything later is "new". */
  const [leftAt, setLeftAt] = useState<number | null>(null);

  const all = useMemo(() => messagesOf(state), [state]);
  const pending = state.pending;
  const limit = DOM_MESSAGE_LIMIT - Math.min(pending.length, DOM_MESSAGE_LIMIT / 2);

  // The window: [start, end) of `all`.
  let end = all.length;
  if (endSequence !== null) {
    end = 0;
    while (end < all.length && (all[end]?.sequence ?? Infinity) <= endSequence) end += 1;
    if (end === 0) end = Math.min(all.length, limit);
  }
  const following = end === all.length;
  const start = Math.max(0, end - limit);
  const newest = all.at(-1)?.sequence ?? 0;

  // "Today" and "Yesterday" are decided each time the list changes.
  const now = new Date();
  const today = dayKey(now);
  const items = useMemo(
    () =>
      layoutMessages(all.slice(start, end), following ? pending : [], {
        selfId,
        dividerAfter: openedReadSequence,
        now,
      }),
    // `today` stands in for `now`: the labels change only when the day does.
    [all, start, end, following, pending, selfId, openedReadSequence, today],
  );

  // A different conversation starts at its own bottom.
  useEffect(() => {
    setEndSequence(null);
    setAtBottom(true);
    setLeftAt(null);
  }, [conversationId]);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (container === null) return;
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    const bottom = distance <= BOTTOM_SLACK_PX;
    stickRef.current = bottom;
    setAtBottom(bottom);
    // Remember the first row on screen, to keep it where it is when rows are added above.
    const top = container.getBoundingClientRect().top;
    anchorRef.current = null;
    for (const row of container.querySelectorAll<HTMLElement>("[data-row]")) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > top) {
        anchorRef.current = { key: row.dataset["row"] ?? "", top: rect.top - top };
        break;
      }
    }
    return { container, bottom };
  }, []);

  function onScroll() {
    const measured = measure();
    if (measured === undefined || !positionedRef.current) return;
    const { container, bottom } = measured;
    if (bottom) {
      setLeftAt(null);
      if (!following) {
        // The reader reached the end of the window: move it towards the newest.
        const next = Math.min(all.length, end + WINDOW_STEP);
        setEndSequence(next >= all.length ? null : (all[next - 1]?.sequence ?? null));
        stickRef.current = false;
      }
      return;
    }
    setLeftAt((current) => current ?? newest);
    if (container.scrollTop <= TOP_TRIGGER_PX) {
      if (start > 0) {
        // Messages already loaded, above the window: move it up.
        const nextEnd = Math.max(limit, end - WINDOW_STEP);
        setEndSequence(all[nextEnd - 1]?.sequence ?? null);
      } else if (state.hasOlder && !loadingOlder) {
        // Pin the window's end, so the page that arrives is shown above it.
        if (all.length >= limit) setEndSequence(all[end - 1]?.sequence ?? null);
        onLoadOlder();
      }
    }
  }

  // Older messages arrived above a pinned window: move the window up by as
  // many rows, so they are shown above the row the reader is on. (Without
  // this the reader, already at the very top, would get no scroll event.)
  const firstId = all[0]?.id;
  const previousFirstRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = previousFirstRef.current;
    previousFirstRef.current = firstId;
    if (previous === undefined || previous === firstId || endSequence === null) return;
    const added = all.findIndex((message) => message.id === previous);
    if (added <= 0) return;
    const nextEnd = Math.max(Math.min(limit, all.length), end - added);
    setEndSequence(nextEnd >= all.length ? null : (all[nextEnd - 1]?.sequence ?? null));
  }, [firstId, all, end, endSequence, limit]);

  // After every change to what is rendered: stay at the bottom if the reader
  // was there, otherwise keep the row they were reading exactly where it was.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (shownRef.current !== conversationId) {
      // Decided here, before the first positioning, and not in a passive
      // effect: that would run after it and undo it.
      shownRef.current = conversationId;
      positionedRef.current = false;
      stickRef.current = true;
      anchorRef.current = null;
    }
    if (container === null || items.length === 0) return;
    if (!positionedRef.current) {
      positionedRef.current = true;
      const divider = container.querySelector<HTMLElement>("[data-new-divider]");
      if (divider !== null) {
        // Open at the first unread message, with a little of what came before.
        container.scrollTop = Math.max(0, divider.offsetTop - container.clientHeight / 3);
      } else {
        container.scrollTop = container.scrollHeight;
      }
      measure();
      return;
    }
    if (stickRef.current && following) {
      container.scrollTop = container.scrollHeight;
      return;
    }
    const anchor = anchorRef.current;
    if (anchor === null) return;
    const row = container.querySelector<HTMLElement>(`[data-row="${CSS.escape(anchor.key)}"]`);
    if (row === null) return;
    const top = row.getBoundingClientRect().top - container.getBoundingClientRect().top;
    container.scrollTop += top - anchor.top;
  }, [conversationId, items, following, measure]);

  // No scroll event comes when the list is already at its top: it opened at
  // the first unread message, or everything loaded fits on screen. One older
  // page is then asked for without one, once per oldest message, so a request
  // that failed is not repeated until the reader scrolls.
  const autoLoadedForRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const container = containerRef.current;
    if (container === null || !positionedRef.current || firstId === undefined) return;
    if (start > 0 || !state.hasOlder || loadingOlder) return;
    if (container.scrollTop > TOP_TRIGGER_PX || autoLoadedForRef.current === firstId) return;
    autoLoadedForRef.current = firstId;
    if (all.length >= limit) setEndSequence(all[end - 1]?.sequence ?? null);
    onLoadOlder();
  }, [items, firstId, start, end, all, limit, state.hasOlder, loadingOlder, onLoadOlder]);

  // The list can change height without a scroll event (first paint, a resize).
  useEffect(() => {
    const container = containerRef.current;
    if (container === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stickRef.current && positionedRef.current) container.scrollTop = container.scrollHeight;
      measure();
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [measure]);

  useEffect(() => {
    const update = () => setFocused(document.hasFocus() && document.visibilityState === "visible");
    update();
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  // Read tracking: the newest message is visible and the tab is focused.
  const reading = atBottom && following && focused && state.loaded;
  useEffect(() => {
    onReading(reading, newest);
  }, [reading, newest, onReading]);

  function jumpToLatest() {
    setEndSequence(null);
    setLeftAt(null);
    stickRef.current = true;
    setAtBottom(true);
    requestAnimationFrame(() => {
      const container = containerRef.current;
      if (container !== null) container.scrollTop = container.scrollHeight;
    });
  }

  const canEdit = permissions.includes("message.edit");
  const canDeleteOwn = permissions.includes("message.delete.own");
  const canDeleteAny = permissions.includes("message.delete.any");
  const self = people.get(selfId);
  const startEdit = useCallback((id: string) => onEditingChange(id), [onEditingChange]);
  const cancelEdit = useCallback(() => onEditingChange(null), [onEditingChange]);
  const saveEdit = useCallback(
    async (id: string, body: string) => {
      const failure = await onSaveEdit(id, body);
      if (failure === null) onEditingChange(null);
      return failure;
    },
    [onSaveEdit, onEditingChange],
  );

  const showJump = !atBottom || !following;
  const newSinceLeft = leftAt !== null && newest > leftAt;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={containerRef}
        role="log"
        aria-label="Messages"
        aria-live="polite"
        aria-relevant="additions"
        aria-busy={loadingOlder || !state.loaded}
        tabIndex={0}
        data-testid="message-list"
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3"
      >
        {loadingOlder && (
          <div className="flex justify-center py-3">
            <Spinner label="Loading older messages" />
          </div>
        )}
        {!state.hasOlder && start === 0 && all.length > 0 && (
          <p className="px-3 pt-6 pb-2 text-sm text-ink-subtle sm:px-4">
            This is the start of the conversation.
          </p>
        )}
        {items.length === 0 && state.loaded && emptyState}
        {items.map((item) => {
          switch (item.kind) {
            case "day":
              return (
                <Separator key={item.key} tone="day">
                  {item.label}
                </Separator>
              );
            case "new":
              return (
                <div key={item.key} data-new-divider data-testid="new-messages-divider">
                  <Separator tone="new">New messages</Separator>
                </div>
              );
            case "message": {
              const { message } = item;
              const own = message.authorId === selfId;
              const author = people.get(message.authorId);
              return (
                <MessageRow
                  key={item.key}
                  message={message}
                  header={item.header}
                  author={author?.name ?? nameIn(people, message.authorId)}
                  image={author?.image ?? null}
                  people={people}
                  selfId={selfId}
                  canEdit={own && canEdit}
                  canDelete={(own && canDeleteOwn) || canDeleteAny}
                  editing={editingId === message.id}
                  onStartEdit={startEdit}
                  onCancelEdit={cancelEdit}
                  onSaveEdit={saveEdit}
                  onDelete={onDelete}
                />
              );
            }
            case "pending":
              return (
                <PendingRow
                  key={item.key}
                  pending={item.pending}
                  header={item.header}
                  author={self?.name ?? "You"}
                  image={self?.image ?? null}
                  onRetry={onRetry}
                  onDiscard={onDiscard}
                />
              );
          }
        })}
      </div>
      {showJump && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <Button
            size="sm"
            onClick={jumpToLatest}
            className="pointer-events-auto shadow-overlay"
            data-testid="jump-to-latest"
          >
            {newSinceLeft ? "New messages · Jump to latest" : "Jump to latest"}
          </Button>
        </div>
      )}
    </div>
  );
}
