/**
 * What must happen in this tab when the user signs out, registered by the
 * features that hold state (messaging closes its socket and drops every
 * message, draft and name). The account menu runs them before it leaves.
 */
const hooks = new Set<() => void>();

/** Registers a hook; returns the function that removes it. */
export function onSignOut(hook: () => void): () => void {
  hooks.add(hook);
  return () => hooks.delete(hook);
}

export function runSignOutHooks(): void {
  for (const hook of [...hooks]) {
    try {
      hook();
    } catch {
      // One feature failing to clean up must not keep the others from it.
    }
  }
}
