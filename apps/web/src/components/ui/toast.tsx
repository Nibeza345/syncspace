"use client";

import { Toast as ToastPrimitive } from "radix-ui";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { cn } from "./cn";

export type ToastTone = "neutral" | "danger";

interface ToastItem {
  id: number;
  title: string;
  description?: string;
  tone: ToastTone;
}

type ShowToast = (toast: { title: string; description?: string; tone?: ToastTone }) => void;

const ToastContext = createContext<ShowToast | null>(null);

/**
 * Transient confirmations. Announced by a live region (polite; assertive for
 * danger), swipe or Escape dismisses, F8 moves focus to the viewport (Radix).
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const show = useCallback<ShowToast>(({ title, description, tone = "neutral" }) => {
    setToasts((current) => [
      ...current,
      { id: Date.now() + Math.random(), title, tone, ...(description ? { description } : {}) },
    ]);
  }, []);
  const value = useMemo(() => show, [show]);
  return (
    <ToastContext.Provider value={value}>
      <ToastPrimitive.Provider swipeDirection="right" duration={5000}>
        {children}
        {toasts.map((toast) => (
          <ToastPrimitive.Root
            key={toast.id}
            type={toast.tone === "danger" ? "foreground" : "background"}
            onOpenChange={(open) => {
              if (!open) setToasts((current) => current.filter((t) => t.id !== toast.id));
            }}
            className={cn(
              "flex items-start gap-3 rounded-md border bg-surface p-3 shadow-overlay data-[state=open]:animate-content-in",
              toast.tone === "danger" ? "border-danger" : "border-border",
            )}
          >
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <ToastPrimitive.Title
                className={cn(
                  "text-base font-medium",
                  toast.tone === "danger" ? "text-danger" : "text-ink",
                )}
              >
                {toast.title}
              </ToastPrimitive.Title>
              {toast.description !== undefined && (
                <ToastPrimitive.Description className="text-sm text-ink-muted">
                  {toast.description}
                </ToastPrimitive.Description>
              )}
            </div>
            <ToastPrimitive.Close
              aria-label="Dismiss notification"
              className="flex size-6 shrink-0 items-center justify-center rounded-sm text-ink-muted hover:bg-hover"
            >
              <svg viewBox="0 0 16 16" className="size-3.5" fill="none" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </ToastPrimitive.Close>
          </ToastPrimitive.Root>
        ))}
        <ToastPrimitive.Viewport
          label="Notifications ({hotkey})"
          className="fixed right-0 bottom-0 z-50 flex w-full max-w-sm flex-col gap-2 p-4 outline-none"
        />
      </ToastPrimitive.Provider>
    </ToastContext.Provider>
  );
}

export function useToast(): ShowToast {
  const show = useContext(ToastContext);
  if (show === null) throw new Error("useToast must be used inside ToastProvider");
  return show;
}
