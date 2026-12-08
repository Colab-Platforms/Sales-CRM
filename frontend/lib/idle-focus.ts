import { focusManager } from "@tanstack/react-query";

/** No key, pointer or scroll for this long counts as "nobody is looking". */
export const IDLE_AFTER_MS = 5 * 60_000;

const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"] as const;

/**
 * Tells React Query the tab is "unfocused" while it is hidden OR the user is idle, so every
 * `refetchInterval` pauses and the database can sleep. Coming back refetches whatever is stale.
 */
export function pausePollingWhenIdle() {
  focusManager.setEventListener((setFocused) => {
    let idle = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastActivity = Date.now();
    const publish = () => setFocused(!idle && document.visibilityState !== "hidden");
    const checkIdle = () => {
      const remaining = lastActivity + IDLE_AFTER_MS - Date.now();
      if (remaining > 0) {
        timer = setTimeout(checkIdle, remaining);
        return;
      }
      idle = true;
      publish();
    };
    const onActivity = () => {
      lastActivity = Date.now();
      if (!idle) return;
      idle = false;
      publish();
      timer = setTimeout(checkIdle, IDLE_AFTER_MS);
    };
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") onActivity();
      publish();
    };

    ACTIVITY_EVENTS.forEach((name) => window.addEventListener(name, onActivity, { passive: true, capture: true }));
    document.addEventListener("visibilitychange", onVisibility);
    timer = setTimeout(checkIdle, IDLE_AFTER_MS);

    return () => {
      clearTimeout(timer);
      ACTIVITY_EVENTS.forEach((name) => window.removeEventListener(name, onActivity, { capture: true }));
      document.removeEventListener("visibilitychange", onVisibility);
    };
  });
}
