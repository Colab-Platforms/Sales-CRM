// Which side a person belongs to. There is one login page: a username is looked up in the main CRM first, then in AI Adoption, and is never allowed to exist on both. After sign-in the side travels
// inside the signed access token and the refresh cookie; both look exactly as before for the main CRM.
import { prisma } from "../../lib/prisma.js";
import { ApiError } from "../../utils/apiError.js";
import { logger } from "../../utils/logger.js";
import STATUS_CODES from "../../utils/statusCodes.js";
import { isAiAdoptionEnabled } from "./workspace.clients.js";
import { currentWorkspace, isAiAdoption, runInWorkspace, type Workspace } from "./workspace.context.js";

const REFRESH_PREFIX = "ai_adoption."; // a refresh token itself never contains a dot (base64url)

const usernameExists = async (workspace: Workspace, username: string): Promise<boolean> =>
  (await runInWorkspace(workspace, async () => prisma.user.findUnique({ where: { username }, select: { id: true } }))) !== null;

/** The same for AI Adoption, seen from the main CRM: a problem over there must not get in the way here. */
async function existsInAiAdoption(username: string): Promise<boolean> {
  if (!isAiAdoptionEnabled()) return false;
  try {
    return await usernameExists("ai_adoption", username);
  } catch (error) {
    logger.error("AI Adoption could not be asked about a username", error);
    return false;
  }
}

/** "main" also when nobody has that username: signing in then fails there with the usual message. */
export async function workspaceOfUsername(username: string): Promise<Workspace> {
  if (await usernameExists("main", username)) return "main";
  return (await existsInAiAdoption(username)) ? "ai_adoption" : "main";
}

/** Called wherever a username is chosen, next to the check on the current side. */
export async function assertUsernameFreeOnOtherSide(username: string): Promise<void> {
  const taken = currentWorkspace() === "main" ? await existsInAiAdoption(username) : await usernameExists("main", username);
  if (taken) throw new ApiError("Username already in use", STATUS_CODES.CONFLICT);
}

/** What is added to a signed token or a returned profile: nothing for the main CRM. */
export const workspaceClaim = <K extends string>(key: K): { [P in K]?: "ai_adoption" } => (isAiAdoption() ? ({ [key]: "ai_adoption" } as { [P in K]?: "ai_adoption" }) : {});

export const encodeRefreshToken = (workspace: Workspace, token: string): string => (workspace === "main" ? token : REFRESH_PREFIX + token);

export const decodeRefreshToken = (raw: string): { workspace: Workspace; token: string } =>
  raw.startsWith(REFRESH_PREFIX) ? { workspace: "ai_adoption", token: raw.slice(REFRESH_PREFIX.length) } : { workspace: "main", token: raw };

/** For a session that says it belongs to `workspace`: with AI Adoption switched off, its sessions have ended. */
export function assertSessionSideAvailable(workspace: Workspace): void {
  if (workspace === "ai_adoption" && !isAiAdoptionEnabled()) throw new ApiError("Session expired. Please sign in again.", STATUS_CODES.UNAUTHORIZED);
}
