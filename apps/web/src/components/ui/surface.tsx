import type { ComponentProps } from "react";
import { cn } from "./cn";

/** A bordered panel. Separation comes from the border, not a shadow. */
export function Surface({
  as: Element = "div",
  padded = true,
  className,
  ...props
}: ComponentProps<"div"> & { as?: "div" | "section" | "article" | "aside"; padded?: boolean }) {
  return (
    <Element
      className={cn(
        "rounded-lg border border-border bg-surface",
        padded && "p-4 sm:p-5",
        className,
      )}
      {...props}
    />
  );
}
