import NextLink from "next/link";

/** The SyncSpace wordmark: two offset squares, in ink (the signal colour is for live state only). */
export function Brand({ href = "/" }: { href?: string }) {
  return (
    <NextLink
      href={href}
      className="inline-flex items-center gap-2 rounded-sm text-md font-semibold tracking-tight text-ink"
    >
      <svg viewBox="0 0 20 20" className="size-5" aria-hidden="true">
        <rect
          x="2"
          y="2"
          width="11"
          height="11"
          rx="2"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        />
        <rect x="8" y="8" width="10" height="10" rx="2" fill="currentColor" />
      </svg>
      SyncSpace
    </NextLink>
  );
}
