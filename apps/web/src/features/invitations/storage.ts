/**
 * Where the `/invite` page keeps an invitation credential between leaving
 * for sign-in or sign-up and coming back (API.md §4.4). `sessionStorage`:
 * one tab, gone when it closes. Cleared after joining, after an invalid
 * response and on sign-out.
 */
export const INVITATION_STORAGE_KEY = "syncspace-invitation";

/** The only places sign-in and sign-up may send a visitor back to. */
export const ALLOWED_NEXT_PATHS = ["/invite"] as const;

export function safeNextPath(next: string | null | undefined): string | null {
  return (ALLOWED_NEXT_PATHS as readonly string[]).includes(next ?? "") ? (next ?? null) : null;
}

export function readStoredInvitation(): string | null {
  try {
    return window.sessionStorage.getItem(INVITATION_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function storeInvitation(credential: string): void {
  try {
    window.sessionStorage.setItem(INVITATION_STORAGE_KEY, credential);
  } catch {
    // Storage disabled: the flow still works within this page load.
  }
}

export function clearStoredInvitation(): void {
  try {
    window.sessionStorage.removeItem(INVITATION_STORAGE_KEY);
  } catch {
    // Nothing stored.
  }
}
