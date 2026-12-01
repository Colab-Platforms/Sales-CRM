"use client";

import { useEffect, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { connectivity } from "@/lib/api-client/client";
import type { ConnectivityState } from "@/lib/connectivity";

const ONLINE: ConnectivityState = { status: "online", reason: null, since: null };

const REASON: Record<NonNullable<ConnectivityState["reason"]>, string> = {
  offline: "This device is offline.",
  unreachable: "The server is not answering.",
  unreadable: "The server's answer could not be read - it may be restarting.",
  error: "The server is reporting a problem.",
};

/** A small, non-blocking notice. The page stays usable; when the server answers again, the data that failed to load is fetched again - no reload needed. */
export function ConnectivityBanner() {
  const queryClient = useQueryClient();
  const state = useSyncExternalStore(connectivity.subscribe, connectivity.getState, () => ONLINE);

  useEffect(() => {
    const restored = connectivity.onRestored(() => {
      // only what is on screen and failed: nothing else is refetched, and no write is ever replayed
      void queryClient.refetchQueries({ type: "active", predicate: (q) => q.state.status === "error" || q.state.error != null });
    });
    const retry = () => void connectivity.retryNow();
    window.addEventListener("online", retry);
    return () => {
      restored();
      window.removeEventListener("online", retry);
    };
  }, [queryClient]);

  if (state.status === "online") return null;
  const restored = state.status === "restored";
  return (
    <div role="status" aria-live="polite" data-testid="connectivity-banner" data-status={state.status}
      className="fixed inset-x-0 bottom-4 z-100 mx-auto flex w-fit max-w-[calc(100vw-2rem)] items-center gap-3 rounded-full border bg-card px-4 py-2 text-sm shadow-lg">
      {restored ? <CheckCircle2 className="size-4 shrink-0 text-emerald-600" aria-hidden /> : <WifiOff className="size-4 shrink-0 text-amber-600" aria-hidden />}
      <span>{restored ? "Connection restored." : `${REASON[state.reason ?? "unreachable"]} Reconnecting…`}</span>
      {restored ? null : (
        <>
          <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
          <Button type="button" size="sm" variant="outline" onClick={() => void connectivity.retryNow()}>Retry now</Button>
        </>
      )}
    </div>
  );
}
