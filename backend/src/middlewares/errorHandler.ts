import { Request, Response, NextFunction } from "express";
import { sendResponse } from "@/utils/responseUtils.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { classifyDatabaseError, sendDatabaseUnavailable } from "@/utils/databaseErrors.js";
import { describeAuthFailure } from "./requestId.js";
import { ApiError } from "@/utils/apiError.js";
import { describeError } from "@/utils/safeError.js";
import { safeRoute, setErrorCategory } from "./requestLog.js";
import { isDeclaredPublic } from "@/utils/publicErrors.js";

export const SERVER_ERROR_MESSAGE = "Something went wrong on the server. Please try again; if it keeps happening, share the reference shown with your administrator.";

export const errorHandler = (err: any, req: Request, res: Response, _next: NextFunction): void => {
  if (err?.statusCode === STATUS_CODES.UNAUTHORIZED || err?.statusCode === STATUS_CODES.FORBIDDEN) {
    console.warn(describeAuthFailure(req, res, err.statusCode, err.message));
  }
  // Never the error object: it can carry the request body, query values or headers. A short scrubbed description and the code locations are enough to find the cause.
  console.error(`[error] ${JSON.stringify({ requestId: res.locals?.requestId ?? null, method: req.method, route: safeRoute(req.originalUrl ?? ""), status: err?.statusCode ?? err?.status ?? 500, ...describeError(err) })}`);
  // A database that is down, over quota or out of connections: a plain, safe 503 - never the raw Prisma message or the error object.
  const database = classifyDatabaseError(err);
  if (database) {
    sendDatabaseUnavailable(res, database);
    return;
  }
  const status = err.statusCode || STATUS_CODES.SERVER_ERROR;
  // Only the application's own ApiError messages (and their documented data) are meant for users. An unexpected exception gets a plain message, and no other error object is ever sent back
  // (a JSON parse error, for one, carries the raw request body).
  const intended = err instanceof ApiError;
  if (status >= 500) setErrorCategory(res, "application");
  // An ApiError's text is the application's own, so it may be shown with a 500 too - unless it carries internal detail (sendResponse checks every message).
  const shown = intended || status < 500 ? err.message : SERVER_ERROR_MESSAGE;
  if (status === 500 && !isDeclaredPublic(shown)) {
    res.status(500).json({ success: false, message: SERVER_ERROR_MESSAGE, data: null });
    return;
  }
  sendResponse(res, false, intended ? err : null, shown, status);
};
