"use client";

import { ToggleGroup } from "radix-ui";
import { useEffect, useState } from "react";
import { applyThemePreference, readThemePreference, type ThemePreference } from "@/lib/theme";
import { cn } from "./cn";

const OPTIONS: { value: ThemePreference; label: string; icon: string }[] = [
  { value: "system", label: "System", icon: "M2.5 3.5h11v7h-11zM6 13.5h4M8 10.5v3" },
  {
    value: "light",
    label: "Light",
    icon: "M8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1",
  },
  { value: "dark", label: "Dark", icon: "M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z" },
];

/**
 * System, light or dark. The choice persists in localStorage and is applied
 * before first paint on the next load (THEME_SCRIPT). Arrow keys move
 * between the options (Radix ToggleGroup).
 */
export function ThemeToggle({ className }: { className?: string }) {
  // Unknown until mounted: the server cannot see localStorage.
  const [preference, setPreference] = useState<ThemePreference | null>(null);
  useEffect(() => setPreference(readThemePreference()), []);

  return (
    <ToggleGroup.Root
      type="single"
      aria-label="Theme"
      value={preference ?? ""}
      onValueChange={(value) => {
        if (value !== "system" && value !== "light" && value !== "dark") return;
        applyThemePreference(value);
        setPreference(value);
      }}
      className={cn(
        "inline-flex rounded-md border border-border-strong bg-surface p-0.5",
        className,
      )}
    >
      {OPTIONS.map((option) => (
        <ToggleGroup.Item
          key={option.value}
          value={option.value}
          aria-label={option.label}
          title={option.label}
          className={cn(
            "flex size-7 items-center justify-center rounded-sm text-ink-muted transition-colors",
            "hover:text-ink data-[state=on]:bg-sunken data-[state=on]:text-ink",
          )}
        >
          <svg viewBox="0 0 16 16" className="size-4" fill="none" aria-hidden="true">
            <path
              d={option.icon}
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  );
}
