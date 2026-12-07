import NextLink from "next/link";
import type { ComponentProps } from "react";
import { cn } from "./cn";

/** An inline text link: underlined, so it never relies on colour alone. */
export function Link({ className, ...props }: ComponentProps<typeof NextLink>) {
  return (
    <NextLink
      className={cn(
        "rounded-sm font-medium text-ink underline decoration-border-strong underline-offset-2 hover:decoration-ink",
        className,
      )}
      {...props}
    />
  );
}
