"use client";

import type { ReactNode } from "react";
import { z } from "zod";
import { ToastProvider } from "./ui/toast";
import { TooltipProvider } from "./ui/tooltip";

// Zod speeds up object parsing with generated code when it can, and finds out
// by trying `new Function`. The Content-Security-Policy forbids that, so the
// attempt would be reported as a violation on every page: tell Zod not to try.
z.config({ jitless: true });

/** Client-side providers shared by every page. */
export function Providers({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider delayDuration={400}>
      <ToastProvider>{children}</ToastProvider>
    </TooltipProvider>
  );
}
