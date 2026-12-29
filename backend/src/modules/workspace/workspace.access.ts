// Which API requests an AI Adoption login may make. An allow-list on purpose: a module that is not named here, including one added later, stays closed to that side until someone opens it.
// (The database login is the second lock: even an open endpoint can only ever reach the ai_adoption tables.)
import "dotenv/config"; // before jwt.ts, which reads JWT_SECRET when imported
import type { NextFunction, Request, Response } from "express";
import { verifyToken } from "../../lib/jwt.js";
import { ApiError } from "../../utils/apiError.js";
import STATUS_CODES from "../../utils/statusCodes.js";

/** Paths are under /api, lower case, without a trailing slash. No `method` = every method. */
const ALLOWED: readonly { method?: "GET"; path: RegExp }[] = [
  { method: "GET", path: /^\/dashboard$/ },
  { path: /^\/admin\/./ }, // users and groups
  { method: "GET", path: /^\/manager\/(groups(\/[^/]+)?|salespersons\/mine)$/ }, // not /manager/analytics (Reports): it counts orders and calls, which this side does not have
  { path: /^\/lead\/leads(\/|$)/ }, // not /lead/lpl (Google Sheets)
  { path: /^\/segments(\/|$)/ },
  { method: "GET", path: /^\/customers(\/[^/]+\/(timeline|deactivation-impact))?$/ }, // the lead page's timeline and the Inbox's New Chat / Delete Customer; not /customers/live (Shopify)
  { path: /^\/customers\/[^/]+\/deactivate$/ },
  { method: "GET", path: /^\/audit$/ },
  { path: /^\/tasks\/./ },
  { method: "GET", path: /^\/calling\/(call-outcomes|leads\/[^/]+\/calls)$/ }, // read by the lead page; no calls can be placed
  { method: "GET", path: /^\/integrations\/sources$/ }, // the Source filter
  { method: "GET", path: /^\/whatsapp\/(status|customers\/[^/]+\/status)$/ },
  { path: /^\/whatsapp\/conversations(\/[^/]+(\/(customer|read|assign|handoff|archive|unarchive|capability|messages))?)?$/ }, // not ai-mode
  { path: /^\/whatsapp\/(messages|templates|campaigns|lead-bulk)(\/|$)/ },
];

export function isAllowedForAiAdoption(method: string, path: string): boolean {
  const verb = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const clean = path.toLowerCase().replace(/(.)\/+$/, "$1"); // the router ignores case and a trailing slash, so this must too
  if (clean.includes("..")) return false;
  return ALLOWED.some((rule) => (!rule.method || rule.method === verb) && rule.path.test(clean));
}

/** Mounted once, ahead of the module routers. Reads the token only to learn the side; a missing or bad one is left for the route's own requireAuth to refuse. */
export function workspaceAccessGuard(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return next();
  let isAi: boolean;
  try {
    isAi = verifyToken(header.slice(7)).ws === "ai_adoption";
  } catch {
    return next();
  }
  if (isAi && !isAllowedForAiAdoption(req.method, req.path)) return next(new ApiError("This is not available in AI Adoption.", STATUS_CODES.FORBIDDEN));
  next();
}
