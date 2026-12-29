import axios, { type InternalAxiosRequestConfig } from "axios";
import { useAuthStore } from "@/stores/auth-store";
import type { CurrentUser } from "@/lib/api-client/types/auth.types";
import { demoUrl, isDemoUser } from "@/lib/demo";
import { SECTION_HEADER, sectionHeaderValue } from "@/lib/section-access";
import { apiErrorMessage, classifyApiError, describeFailure, type ApiFailureRecord } from "@/lib/api-errors";
import { createConnectivityMonitor, probeHealth } from "@/lib/connectivity";

export const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL ?? "http://localhost:5000/api";

// withCredentials: the httpOnly refresh cookie is set by /auth/login and used by /auth/refresh and /auth/logout (cross-origin in production).
export const apiClient = axios.create({
  baseURL: BACKEND_URL,
  headers: { "Content-Type": "application/json" },
  withCredentials: true,
});

/** Sent on cookie-authenticated calls: the backend rejects them without it, which blocks cross-site form posts (CSRF). */
export const AJAX_HEADERS = { "X-Requested-With": "XMLHttpRequest" } as const;

const MAX_REFRESH_MARGIN_MS = 60_000;

const isOnline = () => (typeof navigator === "undefined" ? true : navigator.onLine !== false);

/** One health check at a time, only after a request got no usable answer (see lib/connectivity.ts). */
export const connectivity = createConnectivityMonitor({ probe: () => probeHealth(BACKEND_URL), isOnline });

// The last failures, without ids, query strings, tokens or bodies. In the browser console: crmApiDiagnostics() - what to attach to a "cannot reach the server" report.
const MAX_DIAGNOSTICS = 50;
const failures: ApiFailureRecord[] = [];
export const apiDiagnostics = (): ApiFailureRecord[] => [...failures];
if (typeof window !== "undefined") (window as unknown as { crmApiDiagnostics?: () => ApiFailureRecord[] }).crmApiDiagnostics = apiDiagnostics;

function recordFailure(error: unknown): void {
  const startedAt = (error as { config?: { _startedAt?: number } } | null)?.config?._startedAt;
  const entry = describeFailure(error, isOnline(), startedAt);
  if (entry.kind === "cancelled") return;
  failures.push(entry);
  if (failures.length > MAX_DIAGNOSTICS) failures.shift();
  if (["network", "timeout", "offline", "gateway", "database", "server", "route"].includes(entry.kind)) console.warn("[api]", JSON.stringify(entry));
  // only "no usable answer" is a reason to check whether the server is reachable; a 401, a 404 or an application error proves it is
  if (entry.kind === "network" || entry.kind === "timeout" || entry.kind === "offline" || entry.kind === "gateway") void connectivity.reportFailure();
}

/** Reads the expiry (ms) and how long before it the token should be renewed, from a JWT without verifying it; the server is the one that verifies. */
function tokenTiming(token: string): { expiry: number; margin: number } | null {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof payload.exp !== "number") return null;
    const lifetime = typeof payload.iat === "number" ? (payload.exp - payload.iat) * 1000 : MAX_REFRESH_MARGIN_MS * 5;
    // Renew in the last fifth of the token's life (at most 60s), so a very short token isn't refreshed on every request.
    return { expiry: payload.exp * 1000, margin: Math.min(MAX_REFRESH_MARGIN_MS, lifetime / 5) };
  } catch {
    return null;
  }
}

export const REFRESH_TIMEOUT_MS = 20_000;

// Access tokens are short-lived and kept in memory only. The session itself is the httpOnly refresh cookie: when the access token is
// about to expire (or already has, e.g. after a page reload) it is swapped via /auth/refresh, which also rotates the cookie.
// One shared promise so a burst of parallel requests triggers a single refresh.
let refreshing: Promise<boolean> | null = null;

/** Gets a new access token from the refresh cookie. true = signed in; false = no valid session (store cleared); throws on a network/server fault, leaving the session as it was. A POST: it is never repeated by a timer after a failure. */
export function restoreSession(): Promise<boolean> {
  if (!refreshing) {
    refreshing = axios
      .post<{ data: { accessToken: string; user: CurrentUser } }>(`${BACKEND_URL}/auth/refresh`, {}, { headers: AJAX_HEADERS, withCredentials: true, timeout: REFRESH_TIMEOUT_MS })
      .then((res) => {
        const { token, user: before } = useAuthStore.getState();
        const { accessToken, user } = res.data.data;
        useAuthStore.getState().setSession(accessToken, user);
        // Another tab signed in as someone else (all tabs share one sign-in). This page still shows the previous user's data, maybe the other side's: load it afresh, and never answer,
        // so that a request waiting for this renewal is not sent as the new user.
        if (token && before && (before.id !== user.id || before.workspace !== user.workspace)) {
          // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full page load on purpose: it drops everything held in memory
          window.location.assign("/dashboard");
          return new Promise<boolean>(() => {});
        }
        return true;
      })
      .catch((error) => {
        if (axios.isAxiosError(error) && error.response && (error.response.status === 401 || error.response.status === 403)) {
          useAuthStore.getState().logout();
          return false;
        }
        recordFailure(error);
        throw error;
      })
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

const isAuthCall = (url?: string) => Boolean(url && /^\/auth\/(login|refresh|logout)/.test(url));

// Reads (GET) get a time limit unless the call sets its own: when the database connection stalls, a request could
// otherwise stay pending forever and its page section stay blank. Writes are left without one on purpose (a write that
// times out while the server still completes it invites a second submission), and so are file downloads.
const READ_TIMEOUT_MS = 90_000;
apiClient.interceptors.request.use((config) => {
  (config as { _startedAt?: number })._startedAt = Date.now();
  if ((config.method ?? "get").toLowerCase() === "get" && !config.timeout && config.responseType !== "blob") config.timeout = READ_TIMEOUT_MS;
  return config;
});

apiClient.interceptors.request.use(async (config) => {
  // A DEMO session never talks to the normal API: every call goes to the isolated demo service with the demo token, and is never refreshed through the real session.
  const demoUser = useAuthStore.getState().user;
  if (isDemoUser(demoUser)) {
    if (config.url) config.url = demoUrl(config.url);
    const demoToken = useAuthStore.getState().token;
    if (demoToken) config.headers.Authorization = `Bearer ${demoToken}`;
    return config;
  }
  if (!isAuthCall(config.url)) {
    const current = useAuthStore.getState().token;
    const timing = current ? tokenTiming(current) : null;
    if (timing && timing.expiry - Date.now() < timing.margin) {
      await restoreSession().catch(() => {});
    }
  }
  const token = useAuthStore.getState().token;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  // Team Lead access: name the granted section(s) of the page being viewed, so the server may answer this read as that section. Nothing is sent for anyone without a grant.
  if (typeof window !== "undefined") {
    const section = sectionHeaderValue(useAuthStore.getState().user, window.location.pathname);
    if (section) config.headers[SECTION_HEADER] = section;
  }
  return config;
});

type RetriableConfig = InternalAxiosRequestConfig & { _retried?: boolean };

apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      // An expired or unknown demo session ends the demo; it is never refreshed through the real session.
      if (isDemoUser(useAuthStore.getState().user)) {
        useAuthStore.getState().logout();
        return Promise.reject(error);
      }
      const config = error.config as RetriableConfig | undefined;
      if (isAuthCall(config?.url)) return Promise.reject(error); // a wrong password is a 401 too
      // A request that carried a session gets one refresh-and-retry before the user is logged out.
      if (config && !config._retried && useAuthStore.getState().token) {
        config._retried = true;
        try {
          if (await restoreSession()) return apiClient(config);
        } catch (renewError) {
          // The refresh failed for a reason that says nothing about the sign-in: keep the session, and report what the refresh itself got (no answer, a server error, the database ...).
          Object.assign(error, { sessionRenewFailed: true, sessionRenewError: renewError });
        }
        return Promise.reject(error);
      }
      useAuthStore.getState().logout();
    }
    recordFailure(error);
    return Promise.reject(error);
  },
);

// Keep the in-memory token fresh while the app is open (long-lived streams such as SSE reconnect with it), by refreshing shortly before expiry. (This also keeps an open, active app signed in; the refresh cookie only expires after it has been idle past its limit.)
if (typeof window !== "undefined") {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (token: string | null) => {
    clearTimeout(timer);
    const timing = token && !isDemoUser(useAuthStore.getState().user) ? tokenTiming(token) : null;
    if (!timing) return;
    timer = setTimeout(() => void restoreSession().catch(() => {}), Math.max(timing.expiry - Date.now() - timing.margin, 2_000));
  };
  useAuthStore.subscribe((state, prev) => {
    if (state.token !== prev.token) schedule(state.token);
  });
}

export function getErrorMessage(error: unknown, fallback = "Something went wrong."): string {
  return apiErrorMessage(error, fallback, isOnline());
}

export { classifyApiError };
