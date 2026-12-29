// Background jobs that serve both sides (lead imports, bulk sends, campaigns). Every other job - Shopify, payments, shipping, daily reports... - is the main CRM's alone and does not use this.
import { logger } from "../../utils/logger.js";
import { isAiAdoptionEnabled } from "./workspace.clients.js";
import { runInWorkspace, type Workspace } from "./workspace.context.js";

/**
 * Runs one round of a job for the main CRM, then for AI Adoption if it is on. One after the other on purpose: both send from the same WhatsApp number, so together they stay within the pace of one.
 * A side that fails is logged under `name` and left out of the result; the other side still runs.
 * The side is always set here, because a job can be started by a request from either side and its timers would otherwise keep that side.
 */
export async function forEachWorkspace<T>(name: string, work: (workspace: Workspace) => Promise<T>): Promise<Partial<Record<Workspace, T>>> {
  const results: Partial<Record<Workspace, T>> = {};
  for (const workspace of ["main", "ai_adoption"] as const) {
    if (workspace === "ai_adoption" && !isAiAdoptionEnabled()) continue;
    await runInWorkspace(workspace, async () => {
      try {
        results[workspace] = await work(workspace);
      } catch (error) {
        logger.error(`${name} failed`, error);
      }
    });
  }
  return results;
}
