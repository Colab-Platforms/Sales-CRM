import { Request, Response, NextFunction } from "express";
import STATUS_CODES from "@/utils/statusCodes.js";
import { sendResponse } from "@/utils/responseUtils.js";
import { safeRoute, setErrorCategory } from "./requestLog.js";

export const notFoundHandler = (req: Request, res: Response, _next: NextFunction) => {
  // no query string and no ids in the log: a mistyped URL can carry a search term or a phone number
  console.error(`Route not found: ${req.method} ${safeRoute(req.originalUrl)} requestId=${res.locals?.requestId ?? "-"}`);
  setErrorCategory(res, "route-missing");
  sendResponse(res, false, null, "Route not found", STATUS_CODES.NOT_FOUND);
};
