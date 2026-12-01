// WHAT AN ERROR MAY SAY TO A USER. Three rules, all fail-closed:
//   1. a 500 shows a plain message unless its text was written for users and declared so with publicMessage();
//   2. a per-item failure inside a successful answer uses userFacingReason(): only the application's own errors and the recognised provider errors keep their text;
//   3. whatever the status, text that carries internals (database errors, SQL, stack traces, file paths, connection strings, credentials, socket errors) is never sent - the last line of defence,
//      which also covers text stored earlier and read back.
// The technical detail stays in the server log.

import { ApiError } from "./apiError.js";
import { isDatabaseSourced } from "./errorOrigin.js";

export const INTERNAL_ERROR_MESSAGE = "Something went wrong on the server. Please try again; if it keeps happening, tell your administrator.";
export const INTERNAL_REQUEST_MESSAGE = "The request could not be completed because of an internal error.";
export const INTERNAL_ITEM_MESSAGE = "An internal error occurred. Your administrator can find the details in the server log.";

const INTERNAL_PATTERNS: RegExp[] = [
  // Prisma / database engine
  /Invalid `[^`]*` invocation|\bprisma\.[\w$]|PrismaClient|DriverAdapterError|Raw query failed|Transaction API error|Unique constraint failed|Foreign key constraint|Can't reach database server|Unknown argument `/i,
  // SQL
  /\b(column|relation|table|constraint|schema|function|operator|type|index) ["'`]?[\w.$ ()]{1,80}?["'`]? (does not exist|already exists)|does not exist in the current database|syntax error at or near|violates [\w -]{0,30}constraint|null value in column|duplicate key value|invalid input (syntax|value) for|deadlock detected|canceling statement due to|current transaction is aborted/i,
  // stack traces, runtime errors, server file paths
  /\n\s+at\s|\bat [^\n()]{1,120}\((?:file:|node:|\/|[A-Za-z]:\\)|\b(TypeError|ReferenceError|SyntaxError|RangeError):|Cannot read propert|is not a function\b|\b[A-Za-z]:\\[\w .\\-]+|(?:^|[\s"'(])\/(?:app|opt|home|srv|var|usr|root)\/[\w./-]+|\bnode_modules\b/,
  // sockets and internal hosts
  /\b(ECONN[A-Z]+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH)\b|\.neon\.tech\b/,
  // connection strings and credentials
  /\b(?:postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqps?):\/\/|\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
  /\b(?:Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{12,}|\bEAA[A-Za-z0-9]{20,}|\beyJ[\w-]{8,}\.[\w-]{5,}\.[\w-]*|\bshp(?:at|ss|ca)_[a-fA-F0-9]{16,}|\b(?:sk|cfsk)_(?:live|test|ma)_[\w-]{8,}/,
  /\b(?:access_token|refresh_token|client_secret|api[_-]?key|appsecret_proof)=[^\s&"']{6,}|"(?:password|secret|token|accessToken|clientSecret)"\s*:\s*"[^"]+"/i,
];

export const containsInternalDetail = (text: string): boolean => INTERNAL_PATTERNS.some((pattern) => pattern.test(text));

const MAX_DECLARED = 500;
const declared = new Set<string>();

/** Declares a message the code itself wrote FOR USERS, so it may be shown with a 500. Never pass an exception's own text through this. */
export function publicMessage(text: string): string {
  if (declared.size >= MAX_DECLARED) declared.delete(declared.values().next().value as string);
  declared.add(text);
  return text;
}
export const isDeclaredPublic = (text: string): boolean => declared.has(text) && !containsInternalDetail(text);

/** An Error whose message the code wrote FOR USERS. Never pass another exception's raw text into it - use userFacingReason() for that part. */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    publicMessage(message);
  }
}

// The error classes whose text is written (and sanitised) for users: the application's own, and the ones each provider client raises. Matched by name so that this file imports none of them.
const PUBLIC_ERROR_CLASSES = new Set([
  "ApiError", "UserFacingError",
  "CashfreeConfigError", "FastrrConfigError", "FastrrRecoveryConfigError", "FastrrRecoveryError", "ProviderHttpError", "ShiprocketConfigError",
  "ShopifyApiError", "ShopifyConfigError", "ShopifyCustomerWriteError", "ShopifyGraphQLError", "ShopifyOrderCancelError", "ShopifyOrderCreateError", "ShopifyOrderEditError", "ShopifyOrderMarkAsPaidError", "ShopifyOrderTagError", "ShopifyReconcileError", "ShopifySyncReadError",
  "WhatsAppMediaError", "WhatsAppSendError", "ReportSendRejected", "OrderExtractionError",
  "FatalExportError", "PermanentRecordingError", "RetryableError", "PlanConflictError", "WindowError", "NotACatalogError", "NotACorrectionFileError", "HrmsHttpError",
]);

function isRecognisedError(error: unknown): error is Error {
  if (!(error instanceof Error) || isDatabaseSourced(error)) return false;
  if (error instanceof ApiError) return true;
  return PUBLIC_ERROR_CLASSES.has(error.constructor?.name ?? "") || PUBLIC_ERROR_CLASSES.has(error.name);
}

/** The reason to put in a response or a stored status field for a caught error. Anything unrecognised (a database error, a TypeError, a bare Error) gives `fallback`. */
export function userFacingReason(error: unknown, fallback: string): string {
  if (!isRecognisedError(error)) return fallback;
  return containsInternalDetail(error.message) || !error.message.trim() ? fallback : error.message;
}

const ERROR_FIELD = /(error|errors|reason|failure|failures|warning|warnings|detail|details|error_?messages?)$/i;
const MAX_DEPTH = 8;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/**
 * Replaces internal text in the error-carrying fields of a response body (error, reason, lastError, errorMessage, failureReason, warnings ...), at any depth. Only those fields are looked at, and only
 * text that carries internals is replaced, so ordinary data is never rewritten. Returns the SAME object when there is nothing to change.
 */
export function sanitizePayload<T>(payload: T, depth = 0, inErrorField = false): T {
  if (depth > MAX_DEPTH) return payload;
  if (typeof payload === "string") return (inErrorField && containsInternalDetail(payload) ? INTERNAL_ITEM_MESSAGE : payload) as T;
  if (Array.isArray(payload)) {
    let changed = false;
    const out = payload.map((item) => {
      const next = sanitizePayload(item, depth + 1, inErrorField);
      changed ||= next !== item;
      return next;
    });
    return (changed ? out : payload) as T;
  }
  if (payload instanceof Error) return payload; // serialised by its own enumerable fields only (never the stack)
  if (!isPlainObject(payload)) return payload; // dates, decimals, buffers: left exactly as they are
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    // inside an error field, its "message" (and anything nested) is error text too
    const next = sanitizePayload(value, depth + 1, ERROR_FIELD.test(key) || (inErrorField && /message$/i.test(key)));
    changed ||= next !== value;
    out[key] = next;
  }
  return (changed ? out : payload) as T;
}
