import type { ReactNode } from "react";
import { cn } from "./cn";

export type BadgeTone = "neutral" | "live" | "danger" | "warning";

const TONES: Record<BadgeTone, string> = {
  neutral: "border-border bg-sunken text-ink-muted",
  live: "border-transparent bg-live-soft text-live",
  danger: "border-transparent bg-danger-soft text-danger",
  warning: "border-transparent bg-warning-soft text-warning",
};

/** A short status label. `live` is reserved for live state. */
export function Badge({
  tone = "neutral",
  children,
  className,
}: {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1 rounded-sm border px-1.5 text-xs font-medium whitespace-nowrap",
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export type PresenceStatus = "online" | "away" | "offline";

const PRESENCE_LABEL: Record<PresenceStatus, string> = {
  online: "Online",
  away: "Away",
  offline: "Offline",
};

/**
 * Presence: a filled signal dot when online, a hollow ring when away, a
 * muted dot when offline. Shape differs as well as colour, and the status is
 * always given as text to assistive technology.
 */
export function PresenceDot({ status, className }: { status: PresenceStatus; className?: string }) {
  return (
    <span className={cn("inline-flex items-center", className)}>
      <span
        aria-hidden="true"
        className={cn(
          "block size-2.5 rounded-full border-2",
          status === "online" && "border-live bg-live",
          status === "away" && "border-live bg-transparent",
          status === "offline" && "border-border-strong bg-border-strong",
        )}
      />
      <span className="sr-only">{PRESENCE_LABEL[status]}</span>
    </span>
  );
}

/** Text-only helper for status lines that pair with a presence dot. */
export function presenceLabel(status: PresenceStatus): string {
  return PRESENCE_LABEL[status];
}
