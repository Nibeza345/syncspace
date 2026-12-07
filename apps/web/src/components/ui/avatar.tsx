"use client";

import { Avatar as AvatarPrimitive } from "radix-ui";
import { cn } from "./cn";
import { PresenceDot, presenceLabel, type PresenceStatus } from "./badge";

const SIZES = { sm: "size-6 text-xs", md: "size-8 text-sm", lg: "size-10 text-base" } as const;

/** Up to two initials from a display name. */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? [parts[0], parts[parts.length - 1]] : [parts[0]];
  return (
    letters
      .map((part) => (part === undefined ? "" : (Array.from(part)[0] ?? "")))
      .join("")
      .toUpperCase() || "?"
  );
}

/**
 * A person's picture, falling back to initials. The name is the accessible
 * label unless `decorative` (when the name is already next to it).
 */
export function Avatar({
  name,
  src,
  size = "md",
  presence,
  decorative = false,
  className,
}: {
  name: string;
  src?: string | null;
  size?: keyof typeof SIZES;
  presence?: PresenceStatus;
  decorative?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn("relative inline-flex shrink-0", className)}
      // Children of role="img" are not announced, so the status joins the label.
      {...(decorative
        ? { "aria-hidden": true }
        : {
            role: "img",
            "aria-label": presence === undefined ? name : `${name}, ${presenceLabel(presence)}`,
          })}
    >
      <AvatarPrimitive.Root
        className={cn(
          "inline-flex items-center justify-center overflow-hidden rounded-md border border-border bg-sunken font-medium text-ink-muted select-none",
          SIZES[size],
        )}
      >
        {src ? <AvatarPrimitive.Image src={src} alt="" className="size-full object-cover" /> : null}
        <AvatarPrimitive.Fallback aria-hidden="true">{initials(name)}</AvatarPrimitive.Fallback>
      </AvatarPrimitive.Root>
      {presence !== undefined && (
        <PresenceDot
          status={presence}
          className="absolute -right-0.5 -bottom-0.5 rounded-full bg-surface p-px"
        />
      )}
    </span>
  );
}
