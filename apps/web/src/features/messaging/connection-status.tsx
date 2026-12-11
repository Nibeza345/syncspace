"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useMessaging, useMessagingStore } from "./provider";
import type { MessagingSnapshot } from "./store";

/** A first connection that takes less than this is not worth a line. */
const CONNECTING_GRACE_MS = 1500;

function textFor(connection: MessagingSnapshot["connection"]): string | null {
  switch (connection.status) {
    case "online":
    case "signed-out":
      return null;
    case "connecting":
      return "Connecting…";
    case "reconnecting":
      return "Reconnecting… New messages will appear when the connection is back.";
    case "offline":
      switch (connection.offlineReason) {
        case "network":
          return "You are offline. SyncSpace will reconnect when the network is back.";
        case "too_many_connections":
          return "SyncSpace is open in too many tabs, so this one stopped updating.";
        case "unsupported_version":
          return "This page is out of date and has stopped updating.";
        default:
          return null;
      }
  }
}

/**
 * One line that appears only while the realtime connection is not online,
 * and says what that means. It is a status region: announced politely,
 * never taking focus.
 */
export function ConnectionStatusLine() {
  const snapshot = useMessaging();
  const store = useMessagingStore();
  const connection = snapshot?.connection ?? null;
  const [graceOver, setGraceOver] = useState(false);
  const status = connection?.status ?? null;

  useEffect(() => {
    if (status !== "connecting") {
      setGraceOver(false);
      return;
    }
    const timer = window.setTimeout(() => setGraceOver(true), CONNECTING_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  const text =
    connection === null || (connection.status === "connecting" && !graceOver)
      ? null
      : textFor(connection);

  return (
    <div role="status" data-testid="connection-status" data-status={status ?? undefined}>
      {text !== null && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-warning-soft px-3 py-1.5 text-sm font-medium text-warning sm:px-4">
          <span>{text}</span>
          {connection?.offlineReason === "too_many_connections" && (
            <Button size="sm" onClick={() => store?.reconnect()}>
              Reconnect this tab
            </Button>
          )}
          {connection?.offlineReason === "unsupported_version" && (
            <Button size="sm" onClick={() => window.location.reload()}>
              Reload
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
