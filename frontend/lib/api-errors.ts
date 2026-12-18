// WHAT ACTUALLY WENT WRONG with an API call. A request that gets no readable answer is not always "the server is down": it can be this device being offline, a time limit, a cancelled request, or the
// browser refusing to show an answer (a gateway error page during a restart carries no CORS headers). Pure functions, no imports, so they are tested directly.

export type ApiErrorKind = "offline" | "timeout" | "cancelled" | "network" | "gateway" | "database" | "server" | "route" | "auth" | "forbidden" | "client" | "unknown";

interface ErrorShape {
  isAxiosError?: boolean;
  code?: string;
  config?: { method?: string; url?: string };
  response?: { status: number; data?: unknown; headers?: Record<string, unknown> };
  /** Set by the API client when a request was refused with 401 and renewing the session failed for a reason other than "signed out". */
  sessionRenewFailed?: boolean;
  /** The error of the refresh request itself: it decides what is wrong (no answer, a gateway, the database, a server error). */
  sessionRenewError?: unknown;
}

const asError = (error: unknown): ErrorShape | null => (error && typeof error === "object" && (error as ErrorShape).isAxiosError ? (error as ErrorShape) : null);

export const serverMessage = (error: unknown): string | null => {
  const data = asError(error)?.response?.data as { message?: unknown } | undefined;
  return data && typeof data.message === "string" && data.message.trim() ? data.message : null;
};

const header = (error: ErrorShape, name: string): string | null => {
  const value = error.response?.headers?.[name];
  return typeof value === "string" && value ? value : null;
};

export const requestIdOf = (error: unknown): string | null => {
  const e = asError(error);
  return e ? header(e, "x-request-id") : null;
};

export function classifyApiError(error: unknown, online = true): ApiErrorKind {
  const e = asError(error);
  if (!e) return "unknown";
  if (e.code === "ERR_CANCELED") return "cancelled";
  if (e.sessionRenewFailed) {
    const cause = e.sessionRenewError ? classifyApiError(e.sessionRenewError, online) : "unknown";
    return cause === "unknown" ? (online ? "network" : "offline") : cause;
  }
  if (!e.response) {
    if (!online) return "offline";
    return e.code === "ECONNABORTED" || e.code === "ETIMEDOUT" ? "timeout" : "network";
  }
  const status = e.response.status;
  if (header(e, "x-error-category") === "database") return "database";
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404) return header(e, "x-error-category") === "route-missing" || serverMessage(error) === "Route not found" ? "route" : "client";
  if (status === 502 || status === 504 || (status === 503 && !serverMessage(error))) return "gateway";
  if (status >= 500) return "server";
  return status >= 400 ? "client" : "unknown";
}

/** A read changes nothing, so asking again is safe. Anything else may already have happened on the server. */
export const isRead = (error: unknown): boolean => ["get", "head"].includes((asError(error)?.config?.method ?? "").toLowerCase());

/** Worth asking again automatically: a READ that failed for a passing reason. A write is never retried; a timeout is not either (it already waited its full limit). */
export function isTransientRead(error: unknown): boolean {
  const kind = classifyApiError(error);
  return isRead(error) && (kind === "network" || kind === "gateway");
}

export const MAX_READ_RETRIES = 2;
export const readRetry = (failureCount: number, error: unknown): boolean => failureCount < MAX_READ_RETRIES && isTransientRead(error);
export const readRetryDelay = (attempt: number): number => Math.min(1_000 * 2 ** attempt, 8_000);

/** Why the session could not be renewed / restored, from the refresh request's own outcome: "no answer" is only said when there was no answer. */
export function renewFailureReason(refreshError: unknown, online = true): string {
  const status = asError(refreshError)?.response?.status;
  const code = status ? ` (HTTP ${status})` : "";
  switch (classifyApiError(refreshError, online)) {
    case "offline":
      return "this device is offline";
    case "timeout":
      return "the server took too long to answer";
    case "network":
      return "the server did not answer";
    case "gateway":
      return `the server is temporarily unavailable${code}`;
    case "database":
      return "the system database is temporarily unavailable";
    case "unknown":
      return online ? "of an unexpected problem" : "this device is offline";
    default:
      return `the server reported an error${code}`;
  }
}

const UNKNOWN_OUTCOME = "It is not known whether this action went through - check before trying it again.";

export function apiErrorMessage(error: unknown, fallback = "Something went wrong.", online = true): string {
  const e = asError(error);
  if (!e) return fallback;
  const said = serverMessage(error);
  const id = requestIdOf(error);
  const reference = id ? ` (reference ${id.slice(0, 8)})` : "";
  const read = isRead(error);
  if (e.sessionRenewFailed) {
    const cause = e.sessionRenewError;
    const causeId = requestIdOf(cause);
    return `Your sign-in could not be renewed because ${renewFailureReason(cause, online)}. You are still signed in; try again in a moment.${causeId ? ` (reference ${causeId.slice(0, 8)})` : ""}`;
  }
  switch (classifyApiError(error, online)) {
    case "offline":
      return read ? "You appear to be offline. This will load again when your connection returns." : `You appear to be offline. ${UNKNOWN_OUTCOME}`;
    case "cancelled":
      return "The request was cancelled.";
    case "timeout":
      return read ? "The server took too long to answer. Please try again." : `The server took too long to answer. ${UNKNOWN_OUTCOME}`;
    case "network":
      return read ? "No response from the server. The connection may have dropped, or the server may be restarting." : `No response from the server. ${UNKNOWN_OUTCOME}`;
    case "gateway":
      return said ?? `The server is temporarily unavailable (HTTP ${e.response!.status}). ${read ? "Please try again shortly." : UNKNOWN_OUTCOME}${reference}`;
    case "database":
      return `${said ?? "The system database is temporarily unavailable. Please try again in a few minutes."}${reference}`;
    case "server":
      return `${said ?? `${fallback.replace(/\.$/, "")} (server error ${e.response!.status}).`}${reference}`;
    case "route":
      return `This action is not available on the server (missing API route). The app and the server may be on different versions - please tell your administrator.${reference}`;
    case "auth":
      return said ?? "Your session has expired. Please sign in again.";
    case "forbidden":
      return said ?? "You do not have permission to do this.";
    default:
      return said ?? `${fallback.replace(/\.$/, "")} (server error ${e.response?.status ?? "unknown"}).`;
  }
}

// ------------------------------------------------------------------------------------------------ diagnostics

export interface ApiFailureRecord {
  at: string;
  kind: ApiErrorKind;
  method: string;
  path: string;
  status: number | null;
  code: string | null;
  requestId: string | null;
  durationMs: number | null;
  online: boolean;
}

/** The path without query string and with ids / numbers / addresses removed - nothing that identifies a person or a record. */
export function safePath(url: string | undefined): string {
  return (url ?? "")
    .replace(/^https?:\/\/[^/]+/i, "")
    .split("?")[0]!
    .split("/")
    .map((part) => (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(part) || /@|%40|^\+?(%2B)?\d{3,}$/i.test(part) || (part.length >= 12 && /\d/.test(part)) || part.length > 48 ? ":id" : part))
    .join("/")
    .slice(0, 160);
}

export function describeFailure(error: unknown, online: boolean, startedAt: number | undefined, now = Date.now()): ApiFailureRecord {
  const e = asError(error);
  return {
    at: new Date(now).toISOString(),
    kind: classifyApiError(error, online),
    method: (e?.config?.method ?? "?").toUpperCase(),
    path: safePath(e?.config?.url),
    status: e?.response?.status ?? null,
    code: e?.code ?? null,
    requestId: requestIdOf(error),
    durationMs: startedAt ? now - startedAt : null,
    online,
  };
}
