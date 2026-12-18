// Is the server reachable? Nothing is polled while things work. When a request gets no usable answer, ONE health check runs (however many requests failed at once). If that check answers, only that
// request had a problem and the app says nothing. If not, the app shows that it is reconnecting, asks again with a growing, capped delay, and reloads the failed data once the server answers.

export type ProbeResult =
  | "ok"
  /** The health check was answered with an error status. */
  | "error"
  /** Something answered but the browser was not allowed to read it: a gateway error page (for example while the server restarts) or a CORS refusal. */
  | "unreadable"
  /** Nothing answered. */
  | "unreachable";

export type ConnectivityStatus = "online" | "reconnecting" | "restored";
export interface ConnectivityState { status: ConnectivityStatus; reason: Exclude<ProbeResult, "ok"> | "offline" | null; since: number | null }

export const RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000];
export const RECENT_OK_MS = 10_000;
export const RESTORED_BANNER_MS = 4_000;

export interface MonitorDeps {
  probe: () => Promise<ProbeResult>;
  isOnline?: () => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

export function createConnectivityMonitor({ probe, isOnline = () => true, now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id as ReturnType<typeof setTimeout>) }: MonitorDeps) {
  let state: ConnectivityState = { status: "online", reason: null, since: null };
  let checking = false;
  let timer: unknown = null;
  let bannerTimer: unknown = null;
  let attempt = 0;
  let lastOkAt = Number.NEGATIVE_INFINITY;
  const listeners = new Set<() => void>();
  const restoredListeners = new Set<() => void>();
  const set = (next: ConnectivityState) => {
    state = next;
    for (const l of listeners) l();
  };

  async function check(): Promise<void> {
    if (checking) return; // never two health checks at once
    checking = true;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    let result: ProbeResult;
    try {
      result = await probe();
    } catch {
      result = "unreachable";
    }
    checking = false;
    if (result === "ok") {
      lastOkAt = now();
      attempt = 0;
      if (state.status === "reconnecting") {
        set({ status: "restored", reason: null, since: now() });
        for (const l of restoredListeners) l();
        bannerTimer = setTimer(() => set({ status: "online", reason: null, since: null }), RESTORED_BANNER_MS);
      }
      return;
    }
    if (bannerTimer !== null) clearTimer(bannerTimer);
    set({ status: "reconnecting", reason: isOnline() ? result : "offline", since: state.status === "reconnecting" ? state.since : now() });
    timer = setTimer(() => {
      timer = null;
      void check();
    }, RETRY_DELAYS_MS[Math.min(attempt++, RETRY_DELAYS_MS.length - 1)]!);
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onRestored(listener: () => void) {
      restoredListeners.add(listener);
      return () => void restoredListeners.delete(listener);
    },
    /** A request got no usable answer. Ignored while a check is running or scheduled, and for a few seconds after a successful check. */
    reportFailure(): Promise<void> {
      if (state.status === "reconnecting" || now() - lastOkAt < RECENT_OK_MS) return Promise.resolve();
      return check();
    },
    /** "Retry now", or the browser saying the connection is back. */
    retryNow(): Promise<void> {
      return state.status === "reconnecting" ? check() : Promise.resolve();
    },
  };
}

export type ConnectivityMonitor = ReturnType<typeof createConnectivityMonitor>;

export const HEALTH_TIMEOUT_MS = 10_000;

/** The public liveness check (no login, no database, no outside service). When it cannot be read, a second "no-cors" request tells "something answered" apart from "nothing answered". */
export async function probeHealth(baseUrl: string, doFetch: typeof fetch = fetch, timeoutMs = HEALTH_TIMEOUT_MS): Promise<ProbeResult> {
  const ask = async (mode: RequestMode) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await doFetch(`${baseUrl}/health`, { mode, cache: "no-store", credentials: "omit", signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    return (await ask("cors")).ok ? "ok" : "error";
  } catch {
    try {
      await ask("no-cors");
      return "unreadable";
    } catch {
      return "unreachable";
    }
  }
}
