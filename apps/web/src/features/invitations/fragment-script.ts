import { INVITATION_STORAGE_KEY } from "./storage";

/**
 * Runs inline on `/invite`, with the request's CSP nonce, while the HTML is
 * parsed: before hydration and before `DOMContentLoaded`. It moves the
 * credential from the URL fragment to `sessionStorage` and removes the
 * fragment with `history.replaceState`, so the credential is out of the
 * address bar before any other script runs or the page is painted
 * (API.md §4.4). If storage is disabled the fragment is still removed; the
 * React flow then finds nothing and says so.
 */
export const INVITE_FRAGMENT_SCRIPT = `(function(){try{var h=location.hash.slice(1);if(h){try{sessionStorage.setItem(${JSON.stringify(
  INVITATION_STORAGE_KEY,
)},h)}catch(e){}history.replaceState(history.state,"",location.pathname+location.search)}}catch(e){}})();`;
