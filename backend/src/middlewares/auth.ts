import { Request, Response, NextFunction } from "express";
import { verifyToken, type JwtPayload } from "@/lib/jwt.js";
import { Role, UserStatus } from "../../generated/prisma/enums.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { prisma } from "@/lib/prisma.js";
import { runInWorkspace } from "@modules/workspace/workspace.context.js";
import { assertSessionSideAvailable } from "@modules/workspace/workspace.users.js";
import { apiPathOf, parseSectionHeader, SECTION_HEADER, sectionGrantingRequest } from "@/lib/sectionAccess.js";

export interface AuthUser {
  id: string;
  role: Role;
  username: string;
  /** Set only on a request a Team Lead grant widened to ADMIN (see lib/sectionAccess.ts): the section that allowed it. The account is still a telecaller. */
  viaSection?: string;
}

export interface AuthRequest extends Request {
  user?: AuthUser;
}

// Looked up on every request (primary-key read) so a deleted account is cut off immediately, not when its 15-minute access token expires.
type StatusLookup = (id: string) => Promise<string | null>;
const dbLookup: StatusLookup = async (id) => (await prisma.user.findUnique({ where: { id }, select: { status: true } }))?.status ?? null;
let lookupStatus: StatusLookup = dbLookup;
/** Test seam: lets unit tests that have no database supply user statuses. */
export function setUserStatusLookup(fn: StatusLookup | null): void {
  lookupStatus = fn ?? dbLookup;
}

// Sections an ACTIVE telecaller holds, read live on the requests that ask for one (so a grant or revoke applies on the very next request, no new login).
type GrantsLookup = (userId: string) => Promise<string[]>;
const dbGrants: GrantsLookup = async (userId) =>
  (await prisma.userSectionAccess.findMany({ where: { userId, user: { role: Role.SALESPERSON, status: UserStatus.ACTIVE } }, select: { section: true } })).map((r) => r.section);
let lookupGrants: GrantsLookup = dbGrants;
/** Test seam: lets unit tests that have no database supply a telecaller's granted sections. */
export function setSectionGrantsLookup(fn: GrantsLookup | null): void {
  lookupGrants = fn ?? dbGrants;
}

export async function requireAuth(req: AuthRequest, _res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    next(new ApiError("Authentication required", STATUS_CODES.UNAUTHORIZED));
    return;
  }

  try {
    const payload = verifyToken(header.slice(7));
    const workspace = payload.ws === "ai_adoption" ? "ai_adoption" : "main";
    assertSessionSideAvailable(workspace);
    // From here on - the lookups below and everything the route does - the request reads and writes its own side's tables.
    await runInWorkspace(workspace, () => admit(req, payload, next));
  } catch (error) {
    next(error);
  }
}

async function admit(req: AuthRequest, payload: JwtPayload, next: NextFunction): Promise<void> {
  try {
    if ((await lookupStatus(payload.sub)) === UserStatus.DELETED) {
      next(new ApiError("This account has been deleted", STATUS_CODES.UNAUTHORIZED));
      return;
    }
    req.user = { id: payload.sub, role: payload.role, username: payload.username };
    // Team Lead access: only a telecaller's read that names a section in X-Access-Section costs the extra lookup; everyone else is untouched.
    const claimed = payload.role === Role.SALESPERSON ? parseSectionHeader(req.headers[SECTION_HEADER]) : [];
    if (claimed.length > 0) {
      const path = apiPathOf(req.originalUrl);
      const granted = await lookupGrants(payload.sub);
      const section = sectionGrantingRequest({ role: payload.role, granted, claimed, method: req.method, path });
      if (section) req.user = { id: payload.sub, role: Role.ADMIN, username: payload.username, viaSection: section };
    }
    next();
  } catch (error) {
    next(error);
  }
}

export function requireRole(...roles: Role[]) {
  return (req: AuthRequest, _res: Response, next: NextFunction): void => {
    if (!req.user || !roles.includes(req.user.role)) {
      next(new ApiError("Forbidden", STATUS_CODES.FORBIDDEN));
      return;
    }
    next();
  };
}
