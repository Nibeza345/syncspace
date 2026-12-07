import { cn } from "@/components/ui/cn";

/** The error summary at the top of a form. Focusable so focus can land on it. */
export function FormAlert({
  message,
  className,
}: {
  message?: string | undefined;
  className?: string;
}) {
  if (message === undefined) return null;
  return (
    <div
      role="alert"
      tabIndex={-1}
      data-form-error
      className={cn(
        "rounded-md border border-danger bg-danger-soft px-3 py-2 text-base font-medium text-danger",
        className,
      )}
    >
      {message}
    </div>
  );
}
