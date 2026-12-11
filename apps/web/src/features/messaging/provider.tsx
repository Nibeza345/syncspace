"use client";

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { useToast } from "@/components/ui/toast";
import { createBrowserConnection } from "../realtime/browser";
import { onSignOut } from "../shell/sign-out";
import { type MessagingSnapshot, MessagingStore } from "./store";
import { browserTransport } from "./transport";

/**
 * One messaging store, and with it one realtime connection, per workspace
 * per tab. It is created after mount (it needs the browser), so the first
 * render on the server and in the browser are the same loading state.
 */

const StoreContext = createContext<MessagingStore | null>(null);

const noSubscription = () => () => undefined;
const noSnapshot = () => null;

export function MessagingProvider({
  selfId,
  workspaceId,
  children,
}: {
  selfId: string;
  workspaceId: string;
  children: ReactNode;
}) {
  const [store, setStore] = useState<MessagingStore | null>(null);

  useEffect(() => {
    const { connection, dispose: disposeConnection } = createBrowserConnection();
    const created = new MessagingStore(
      {
        transport: browserTransport,
        connection,
        setTimeout: (callback, ms) => window.setTimeout(callback, ms),
        clearTimeout: (handle) => window.clearTimeout(handle as number | undefined),
        newId: () => crypto.randomUUID(),
        now: () => new Date(),
      },
      { selfId, workspaceId },
    );
    const dispose = () => {
      created.dispose();
      disposeConnection();
    };
    // §10.3: coming back to the tab catches up on what was missed.
    const focus = () => created.focusReturned();
    const visible = () => {
      if (document.visibilityState === "visible") created.focusReturned();
    };
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", visible);
    const removeSignOutHook = onSignOut(dispose);
    created.start();
    setStore(created);
    return () => {
      window.removeEventListener("focus", focus);
      document.removeEventListener("visibilitychange", visible);
      removeSignOutHook();
      dispose();
      setStore(null);
    };
  }, [selfId, workspaceId]);

  return (
    <StoreContext.Provider value={store}>
      {store !== null && <StoreEffects store={store} />}
      {children}
    </StoreContext.Provider>
  );
}

/** Leaves the page when the session or the workspace is gone, and shows notices. */
function StoreEffects({ store }: { store: MessagingStore }) {
  const toast = useToast();
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const signedOut = snapshot.connection.status === "signed-out";
  const { workspaceGone, notice } = snapshot;

  useEffect(() => {
    if (!signedOut) return;
    // §17: the session ended elsewhere. A full navigation discards everything in this tab.
    store.dispose();
    window.location.assign("/sign-in");
  }, [signedOut, store]);

  useEffect(() => {
    if (!workspaceGone) return;
    store.dispose();
    window.location.assign("/home");
  }, [workspaceGone, store]);

  useEffect(() => {
    if (notice === null) return;
    toast({ title: notice.title, description: notice.description, tone: "danger" });
    store.clearNotice(notice.id);
  }, [notice, store, toast]);

  return null;
}

/** The store, or `null` before it exists (first render) and after sign-out. */
export function useMessagingStore(): MessagingStore | null {
  return useContext(StoreContext);
}

/** The store's current snapshot, or `null` while there is no store. */
export function useMessaging(): MessagingSnapshot | null {
  const store = useContext(StoreContext);
  return useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.getSnapshot ?? noSnapshot,
    noSnapshot,
  );
}
