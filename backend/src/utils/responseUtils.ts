import type { Response } from "express";
import { classifyDatabaseMessage } from "./databaseErrors.js";
import { scrub } from "./safeError.js";
import { containsInternalDetail, INTERNAL_ERROR_MESSAGE, INTERNAL_REQUEST_MESSAGE, isDeclaredPublic, sanitizePayload } from "./publicErrors.js";

export { INTERNAL_ERROR_MESSAGE };

const lastLine = (message: string) => scrub(message.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "").slice(0, 200);

export function sendResponse(
  res: Response,
  success: boolean,
  data: unknown,
  message: string,
  status: number,
): void {
  if (!success && status === 500) {
    // Many controllers answer their own caught exception with a 500 and its raw text. A database failure (known by its SOURCE, not by network wording) becomes the same safe 503 as everywhere else.
    const database = classifyDatabaseMessage(String(message));
    if (database) {
      console.error(`[error] ${JSON.stringify({ requestId: res.locals?.requestId ?? null, category: "database", kind: database.kind, message: lastLine(String(message)) })}`);
      res.setHeader?.("Retry-After", String(database.retryAfterSeconds));
      res.setHeader?.("X-Error-Category", "database");
      if (res.locals) res.locals.errorCategory = "database";
      res.status(503).json({ success: false, message: database.message, data: null });
      return;
    }
    // Fail closed: only text declared as written for users is shown with a 500.
    if (!isDeclaredPublic(String(message))) {
      console.error(`[error] ${JSON.stringify({ requestId: res.locals?.requestId ?? null, category: "application", message: lastLine(String(message)) })}`);
      res.setHeader?.("X-Error-Category", "application");
      res.status(500).json({ success: false, message: INTERNAL_ERROR_MESSAGE, data: null });
      return;
    }
  }
  let shown = message;
  if (!success && typeof message === "string" && containsInternalDetail(message)) {
    console.error(`[error] ${JSON.stringify({ requestId: res.locals?.requestId ?? null, category: "application", status, message: lastLine(message) })}`);
    shown = status >= 500 ? INTERNAL_ERROR_MESSAGE : INTERNAL_REQUEST_MESSAGE;
  }
  // Per-item failures travel inside `data`, also in successful answers (bulk actions, stored job and delivery errors).
  res.status(status).json({ success, message: shown, data: sanitizePayload(data) });
}
