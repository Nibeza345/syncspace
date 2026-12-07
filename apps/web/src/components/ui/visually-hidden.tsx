import { VisuallyHidden as VisuallyHiddenPrimitive } from "radix-ui";
import type { ReactNode } from "react";

/** Text for assistive technology only (the `sr-only` utility does the same in markup). */
export function VisuallyHidden({ children }: { children: ReactNode }) {
  return <VisuallyHiddenPrimitive.Root>{children}</VisuallyHiddenPrimitive.Root>;
}
