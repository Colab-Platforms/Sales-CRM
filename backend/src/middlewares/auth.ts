import { Request, Response, NextFunction } from "express";
import { verifyToken } from "@/lib/jwt.js";
import { Role, UserStatus } from "../../generated/prisma/enums.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { prisma } from "@/lib/prisma.js";

export interface AuthUser {
  id: string;
  role: Role;
  username: string;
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

export async function requireAuth(req: AuthRequest, _res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    next(new ApiError("Authentication required", STATUS_CODES.UNAUTHORIZED));
    return;
  }

  try {
    const payload = verifyToken(header.slice(7));
    if ((await lookupStatus(payload.sub)) === UserStatus.DELETED) {
      next(new ApiError("This account has been deleted", STATUS_CODES.UNAUTHORIZED));
      return;
    }
    req.user = { id: payload.sub, role: payload.role, username: payload.username };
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
