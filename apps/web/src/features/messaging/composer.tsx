"use client";

import { MESSAGING_LIMITS, type User } from "@syncspace/contracts";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { type MentionPairs, mentionQueryAt, suggestMentions, toWire } from "./mentions";
import type { Draft } from "./store";

const LIMIT = MESSAGING_LIMITS.messageBodyMax;
/** The counter appears for the last 200 characters. */
const COUNTER_FROM = LIMIT - 200;
const MAX_HEIGHT_PX = 200;

const number = new Intl.NumberFormat("en");

/** True while an input method is composing: Enter then confirms the composition, it does not send. */
export function isComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

/** Grows a textarea with its content, up to a limit. */
export function useAutoHeight(value: string) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight + 2, MAX_HEIGHT_PX)}px`;
  }, [value]);
  return ref;
}

export const TEXTAREA_CLASS =
  "block w-full min-w-0 resize-none rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-ink placeholder:text-ink-subtle aria-invalid:border-danger";

/**
 * The message box. Enter sends, Shift+Enter adds a line, and Enter during an
 * input-method composition does neither. The draft is kept per conversation
 * in memory (never in browser storage) through `loadDraft` and `saveDraft`.
 * Typing `@` at the start of a word offers the conversation's members.
 */
export function Composer({
  conversationId,
  placeholder,
  members,
  loadDraft,
  saveDraft,
  onSend,
  onEditLast,
  focusSignal,
  notice,
}: {
  conversationId: string;
  placeholder: string;
  members: readonly User[];
  loadDraft: (conversationId: string) => Draft;
  saveDraft: (conversationId: string, draft: Draft) => void;
  onSend: (body: string) => void;
  /** Up arrow in an empty box: edit the reader's last message. */
  onEditLast: () => void;
  /** Changes when focus should return to the box (an inline edit ended). */
  focusSignal: number;
  /** Shown instead of the box when the reader cannot post here. */
  notice?: ReactNode;
}) {
  const [text, setText] = useState("");
  const [pairs, setPairs] = useState<MentionPairs>([]);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  /** The `@` position the reader dismissed with Escape. */
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const ref = useAutoHeight(text);
  const listId = useId();
  const counterId = useId();
  const hintId = useId();

  // Each conversation has its own draft: load it when the conversation changes.
  useEffect(() => {
    const draft = loadDraft(conversationId);
    setText(draft.text);
    setPairs(draft.mentions);
    setDismissed(null);
    setAnnouncement("");
  }, [conversationId, loadDraft]);

  // The box takes focus when a conversation opens and when an inline edit
  // ends. On a touch screen opening a conversation leaves focus alone: taking
  // it would raise the on-screen keyboard over what the reader came to read.
  const hasBox = notice === undefined;
  useEffect(() => {
    if (!hasBox) return;
    if (focusSignal === 0 && !window.matchMedia("(pointer: fine)").matches) return;
    ref.current?.focus();
  }, [conversationId, focusSignal, hasBox, ref]);

  function update(next: string, nextPairs: MentionPairs = pairs) {
    setText(next);
    setPairs(nextPairs);
    saveDraft(conversationId, { text: next, mentions: nextPairs });
  }

  const wire = toWire(text, pairs);
  const length = wire.trim().length;
  const over = length > LIMIT;

  const query = mentionQueryAt(text, caret);
  const suggestions =
    query === null || query.start === dismissed ? [] : suggestMentions(members, query.query);
  const open = suggestions.length > 0;
  const activeIndex = Math.min(active, Math.max(0, suggestions.length - 1));

  function choose(member: User) {
    if (query === null) return;
    const before = text.slice(0, query.start);
    const after = text.slice(caret);
    const inserted = `@${member.name} `;
    const nextPairs = pairs.some((pair) => pair[0] === member.name)
      ? pairs
      : [...pairs, [member.name, member.id] as const];
    update(before + inserted + after.replace(/^ /, ""), nextPairs);
    const position = before.length + inserted.length;
    setCaret(position);
    setActive(0);
    setAnnouncement(`${member.name} mentioned.`);
    // After React has written the new value.
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(position, position);
    });
  }

  function send() {
    const body = wire.trim();
    if (body === "") return;
    if (over) {
      setAnnouncement(`Too long: ${number.format(length)} of ${number.format(LIMIT)} characters.`);
      return;
    }
    onSend(body);
    update("", []);
    setCaret(0);
    setAnnouncement("");
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // An input method is composing: every key belongs to it.
    if (isComposing(event)) return;
    if (open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive((activeIndex + step + suggestions.length) % suggestions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const member = suggestions[activeIndex];
        if (member !== undefined) {
          event.preventDefault();
          choose(member);
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(query?.start ?? null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send();
      return;
    }
    if (event.key === "ArrowUp" && text === "") {
      event.preventDefault();
      onEditLast();
    }
  }

  if (notice !== undefined) {
    return (
      <div className="border-t border-border px-3 py-3 sm:px-4" data-testid="composer-notice">
        {notice}
      </div>
    );
  }

  return (
    <form
      className="relative border-t border-border px-3 py-3 sm:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label="People to mention"
          className="absolute right-3 bottom-full left-3 z-20 mb-1 max-h-64 overflow-y-auto rounded-md border border-border bg-surface p-1 shadow-overlay sm:right-auto sm:left-4 sm:w-72"
        >
          {suggestions.map((member, index) => (
            <li
              key={member.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              className={cn(
                "flex h-8 cursor-default items-center gap-2 rounded-sm px-2 text-base",
                index === activeIndex && "bg-hover",
              )}
              // Keep focus in the text box.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(member)}
              onMouseEnter={() => setActive(index)}
            >
              <Avatar name={member.name} src={member.image} size="sm" decorative />
              <span className="truncate">{member.name}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-2">
        <label className="sr-only" htmlFor={`${listId}-input`}>
          {placeholder}
        </label>
        <textarea
          ref={ref}
          id={`${listId}-input`}
          rows={1}
          value={text}
          placeholder={placeholder}
          // A text box with a list popup (ARIA 1.2): the active option is
          // announced through aria-activedescendant while focus stays here.
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
          aria-invalid={over || undefined}
          aria-describedby={`${hintId}${length >= COUNTER_FROM ? ` ${counterId}` : ""}`}
          className={TEXTAREA_CLASS}
          onChange={(event) => {
            update(event.target.value);
            setCaret(event.target.selectionStart);
            setDismissed(null);
            setActive(0);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onBlur={() => setDismissed(query?.start ?? null)}
        />
        <Button type="submit" variant="primary" disabled={length === 0 || over}>
          Send
        </Button>
      </div>
      <div className="mt-1 flex min-h-4 items-center justify-between gap-3 text-xs text-ink-subtle">
        <span id={hintId}>Enter to send, Shift+Enter for a new line, @ to mention someone.</span>
        {length >= COUNTER_FROM && (
          <span
            id={counterId}
            data-testid="composer-counter"
            className={cn("font-medium tabular-nums", over ? "text-danger" : "text-ink-muted")}
          >
            {number.format(length)} / {number.format(LIMIT)}
          </span>
        )}
      </div>
      <span role="status" className="sr-only">
        {announcement}
      </span>
    </form>
  );
}
