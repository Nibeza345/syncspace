/**
 * Theme selection (DESIGN_SYSTEM.md §5). "system" follows
 * `prefers-color-scheme`; "light" and "dark" are explicit overrides stored in
 * localStorage and applied as `data-theme` on <html>.
 */

export type ThemePreference = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "syncspace-theme";

export function isExplicitTheme(value: unknown): value is "light" | "dark" {
  return value === "light" || value === "dark";
}

/**
 * Runs inline in <head>, with the request's CSP nonce, before the first
 * paint: an explicit choice is applied before any content renders, so a
 * reload never flashes the wrong theme.
 */
export const THEME_SCRIPT = `try{var t=localStorage.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)});if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;

/** Reads the stored preference in the browser. */
export function readThemePreference(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isExplicitTheme(stored) ? stored : "system";
  } catch {
    return "system";
  }
}

/** Applies and stores a preference in the browser. */
export function applyThemePreference(preference: ThemePreference): void {
  const root = document.documentElement;
  if (preference === "system") {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = preference;
  }
  try {
    if (preference === "system") window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage can be disabled; the choice then lasts for this page only.
  }
}
