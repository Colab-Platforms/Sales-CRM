import type { NextFunction, Request, Response } from "express";

// One safe log line for every request that matters when someone reports "cannot reach the server": failed, slow, or abandoned before an answer. It lets the host's logs tell apart an application
// exception, a database failure, a missing route, a refused login and a request that was simply too slow. It records the method, the route with every identifier removed and no query string, the status,
// the duration and the correlation id (also returned to the browser as X-Request-Id). Never a header, cookie, body or query value.

export const SLOW_REQUEST_MS = 3_000;
export const ERROR_CATEGORY_HEADER = "X-Error-Category";

export type RequestCategory = "database" | "application" | "route-missing" | "gateway" | "auth" | "client" | "slow" | "aborted";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The path without its query string and without anything that could identify a person or a record: ids, numbers, e-mail addresses, phone numbers and long tokens become ":id". */
export function safeRoute(url: string): string {
  const path = (url ?? "").split("?")[0]!.split("#")[0]!;
  return path
    .split("/")
    .map((part) => {
      if (!part) return part;
      let value = part;
      try {
        value = decodeURIComponent(part);
      } catch {
        return ":id";
      }
      return UUID.test(value) || /@|^\+?\d[\d\s-]{2,}$/.test(value) || (value.length >= 12 && /\d/.test(value)) || value.length > 48 ? ":id" : part;
    })
    .join("/")
    .slice(0, 200);
}

/** Marks what kind of failure this response is, for the log line and (as a header the browser may read) for the frontend. */
export function setErrorCategory(res: Response, category: "database" | "application" | "route-missing"): void {
  if (res.locals) res.locals.errorCategory = category;
  if (!res.headersSent) res.setHeader(ERROR_CATEGORY_HEADER, category);
}

export function categorize(status: number, marked: unknown, ms: number): RequestCategory | null {
  if (marked === "database" || marked === "route-missing") return marked;
  if (status === 502 || status === 504) return "gateway";
  if (status >= 500) return "application";
  if (status === 401 || status === 403) return "auth";
  if (status >= 400) return "client";
  return ms >= SLOW_REQUEST_MS ? "slow" : null;
}

type Log = (line: string) => void;

export function createRequestLog({ log = (line: string) => console.log(line), now = () => Date.now() }: { log?: Log; now?: () => number } = {}) {
  let active = 0;
  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const started = now();
    active++;
    let done = false;
    const finish = (aborted: boolean) => {
      if (done) return;
      done = true;
      active--;
      const ms = now() - started;
      // a long-lived event stream is not a slow request
      const stream = String(res.getHeader("content-type") ?? "").includes("text/event-stream");
      const category = aborted ? (stream ? null : "aborted") : categorize(res.statusCode, res.locals?.errorCategory, stream ? 0 : ms);
      if (!category) return;
      // expected "not signed in" noise from token refresh is not worth a line unless it is slow
      log(`[http] ${JSON.stringify({ category, status: aborted ? null : res.statusCode, method: req.method, route: safeRoute(req.originalUrl ?? req.url), ms, requestId: res.locals?.requestId ?? null, active })}`);
    };
    res.once("finish", () => finish(false));
    res.once("close", () => finish(!res.writableFinished)); // the client (or the proxy) gave up before the answer was sent
    next();
  };
  return Object.assign(middleware, { activeCount: () => active });
}
