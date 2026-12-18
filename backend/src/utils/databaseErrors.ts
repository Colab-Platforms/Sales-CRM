import type { Response } from "express";
import STATUS_CODES from "@/utils/statusCodes.js";
import { sendResponse } from "@/utils/responseUtils.js";
import { databaseErrorsOfThisRequest, isDatabaseSourced } from "@/utils/errorOrigin.js";

// A database that is temporarily unavailable, over its provider quota, out of connections or too slow is not a bug in the request: the caller should be told plainly to try again
// later, with a 503 - and must never be sent the raw Prisma text (it names source files and the failing query) or the error object (it carries driver codes and metadata).

export type DatabaseErrorKind = "quota" | "unavailable" | "timeout";

export interface SafeDatabaseError {
  kind: DatabaseErrorKind;
  status: 503;
  /** Safe to show to any user. */
  message: string;
  retryAfterSeconds: number;
}

export const DATABASE_UNAVAILABLE_MESSAGE = "The system database is temporarily unavailable. Please try again in a few minutes.";

// Postgres class 53 = "insufficient resources" (53000 is what Neon returns when the account/project quota is exceeded; 53300 too many connections).
const RESOURCE_SQLSTATES = /^53\d{3}$/;
// Prisma: P1001/P1002 cannot reach the server, P1008 timeout, P1017 server closed the connection, P2024 pool timeout, P2028 transaction API error (expired / closed).
const UNAVAILABLE_PRISMA = new Set(["P1001", "P1002", "P1017"]);
const TIMEOUT_PRISMA = new Set(["P1008", "P2024", "P2028"]);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Every place a driver may put the SQLSTATE / provider code, without ever returning the error itself. */
function codesOf(error: any): string[] {
  const out: string[] = [];
  const push = (v: unknown) => { const s = text(v); if (s) out.push(s); };
  push(error?.code);
  push(error?.meta?.code);
  push(error?.meta?.driverAdapterError?.cause?.originalCode);
  push(error?.meta?.driverAdapterError?.cause?.kind);
  push(error?.cause?.code);
  push(error?.originalCode);
  return out;
}

// Words only Prisma or Neon use for their own failures. Everything else (ECONNREFUSED, ETIMEDOUT, "connection closed", "exceeded your quota") is also how an outside provider fails.
const DATABASE_QUOTA_TEXT = /(your )?(account or project|project) has exceeded the [\w ]{0,40}quota/i;
const DATABASE_UNAVAILABLE_TEXT = /can't reach database server|server has closed the connection\.|connection terminated unexpectedly/i;
const DATABASE_TIMEOUT_TEXT = /^Transaction API error: .*(expired transaction|unable to start a transaction)|Transaction API error: (a query cannot be executed on an expired transaction|transaction already closed)|timed out fetching a new connection from the connection pool|timeout exceeded when trying to connect/i;
// Used ONLY once the source is known to be the database.
const SOURCED_UNAVAILABLE_TEXT = /connection (terminated|closed|refused)|terminating connection|too many (connections|clients)|server closed the connection|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|fetch failed|websocket|socket hang up/i;
const SOURCED_TIMEOUT_TEXT = /ETIMEDOUT|timed? ?out|query timeout|statement timeout|expired transaction/i;

const quota = (): SafeDatabaseError => ({ kind: "quota", status: 503, message: DATABASE_UNAVAILABLE_MESSAGE, retryAfterSeconds: 300 });
const unavailable = (): SafeDatabaseError => ({ kind: "unavailable", status: 503, message: DATABASE_UNAVAILABLE_MESSAGE, retryAfterSeconds: 60 });
const timedOut = (): SafeDatabaseError => ({ kind: "timeout", status: 503, message: DATABASE_UNAVAILABLE_MESSAGE, retryAfterSeconds: 30 });

/** Is this a database that is down, over quota, full or too slow? Needs evidence of the SOURCE: a code or wording only the database produces, or an error the database layer raised. */
export function classifyDatabaseError(error: unknown): SafeDatabaseError | null {
  if (!error || typeof error !== "object") return null;
  const e = error as any;
  const message = `${text(e.message)} ${text(e.meta?.message)} ${text(e.meta?.driverAdapterError?.cause?.message)} ${text(e.cause?.message)}`.trim();
  const codes = codesOf(e);

  if (codes.includes("53000") || DATABASE_QUOTA_TEXT.test(message)) return quota();
  if (codes.some((c) => RESOURCE_SQLSTATES.test(c) || UNAVAILABLE_PRISMA.has(c)) || DATABASE_UNAVAILABLE_TEXT.test(message)) return unavailable();
  if (codes.some((c) => TIMEOUT_PRISMA.has(c)) || DATABASE_TIMEOUT_TEXT.test(message)) return timedOut();
  if (!isDatabaseSourced(error)) return null;

  if (/exceeded the [\w ]{0,40}quota|quota (has been )?exceeded/i.test(message)) return quota();
  // 08xxx = connection failure, 57P0x = the server is shutting down / not accepting, 57014 = cancelled by the statement time limit
  if (codes.some((c) => /^(08\d{3}|57P0\d)$/.test(c))) return unavailable();
  if (codes.includes("57014") || SOURCED_TIMEOUT_TEXT.test(message)) return timedOut();
  if (SOURCED_UNAVAILABLE_TEXT.test(message)) return unavailable();
  // The Neon driver's transport failure: a bare websocket ErrorEvent, with no code at all.
  if (e.constructor?.name === "ErrorEvent") return unavailable();
  return null; // a database error that is a bug (missing column, constraint, bad query): an application error, never "temporarily unavailable"
}

/** For code that only has the MESSAGE (a controller's catch block): matches it to a database error raised during this request, or to wording only the database uses. */
export function classifyDatabaseMessage(message: string): SafeDatabaseError | null {
  for (const error of databaseErrorsOfThisRequest()) {
    const own = text((error as { message?: unknown }).message).trim();
    if (own.length >= 8 && message.includes(own)) {
      const safe = classifyDatabaseError(error);
      if (safe) return safe;
    }
  }
  return classifyDatabaseError({ message });
}

/** Answers with the safe 503 (message only, no error object) and a Retry-After header. */
export function sendDatabaseUnavailable(res: Response, safe: SafeDatabaseError): void {
  res.setHeader("Retry-After", String(safe.retryAfterSeconds));
  // lets the browser (and the request log) tell a database outage apart from an unreachable server or an application bug
  res.setHeader("X-Error-Category", "database");
  if (res.locals) res.locals.errorCategory = "database";
  sendResponse(res, false, null, safe.message, STATUS_CODES.SERVICE_UNAVAILABLE);
}

/** For controller catch blocks: answers with the safe 503 and returns true when `error` is a database-availability failure; otherwise does nothing and returns false. */
export function respondIfDatabaseUnavailable(res: Response, error: unknown): boolean {
  const safe = classifyDatabaseError(error);
  if (!safe) return false;
  sendDatabaseUnavailable(res, safe);
  return true;
}
