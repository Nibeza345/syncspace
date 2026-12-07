"use client";

import { Checkbox as CheckboxPrimitive } from "radix-ui";
import { type ComponentProps, useId } from "react";
import { cn } from "./cn";
import { Label } from "./form";

/** A checkbox with its label. Space toggles it; the label is clickable. */
export function Checkbox({
  label,
  className,
  id,
  ...props
}: ComponentProps<typeof CheckboxPrimitive.Root> & { label: string }) {
  const generated = useId();
  const controlId = id ?? generated;
  return (
    <div className={cn("flex items-center gap-2", className)}>
      <CheckboxPrimitive.Root
        id={controlId}
        className={cn(
          "flex size-4 shrink-0 items-center justify-center rounded-sm border border-border-strong bg-surface",
          "data-[state=checked]:border-ink data-[state=checked]:bg-ink data-[state=checked]:text-ink-inverse",
          "disabled:cursor-not-allowed disabled:opacity-50",
        )}
        {...props}
      >
        <CheckboxPrimitive.Indicator>
          <svg viewBox="0 0 16 16" className="size-3" fill="none" aria-hidden="true">
            <path
              d="M3.5 8.5 6.5 11.5 12.5 4.5"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
      <Label htmlFor={controlId} className="font-normal">
        {label}
      </Label>
    </div>
  );
}
