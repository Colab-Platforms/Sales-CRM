// Switches the AI Adoption side on when the server starts. Off = AI_ADOPTION_DATABASE_URL is not set. A wrong or unreachable database never stops the main CRM: the side stays off, the log says why,
// and it is tried again every minute.
import type { PrismaClient } from "../../../generated/prisma/client.js";
import { logger } from "../../utils/logger.js";
import { createDatabaseClient, mainClient, setAiAdoptionClient } from "./workspace.clients.js";

const CHECK_TIMEOUT_MS = 15_000; // the server waits for the first check before it starts listening
const RETRY_MS = 60_000;

export type AiAdoptionHealth = { ok: true } | { ok: false; reason: string };

/** The side may only be used when it is really separate and has every migration the main side has. */
export async function checkAiAdoption(main: PrismaClient, ai: PrismaClient): Promise<AiAdoptionHealth> {
  const [{ schema }] = await ai.$queryRaw<[{ schema: string | null }]>`SELECT current_schema()::text AS schema`;
  if (schema !== "ai_adoption") return { ok: false, reason: `The AI Adoption login uses "${schema}" by default instead of "ai_adoption", so it could reach the wrong tables` };

  const reachable = await ai.$queryRaw<{ name: string }[]>`
    SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE')
    ORDER BY 1 LIMIT 3`;
  if (reachable.length > 0) return { ok: false, reason: `The AI Adoption login can read the main CRM's tables (${reachable.map((table) => table.name).join(", ")})` };

  const finished = async (client: PrismaClient) => (await client.$queryRaw<{ name: string }[]>`SELECT migration_name AS name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY 1`).map((row) => row.name);
  const [mainMigrations, aiMigrations] = await Promise.all([finished(main), finished(ai)]);
  const missing = mainMigrations.filter((name) => !aiMigrations.includes(name));
  if (missing.length > 0) return { ok: false, reason: `AI Adoption is missing migrations: ${missing.join(", ")}. Run npm run db:deploy:ai` };
  return { ok: true };
}

let retry: NodeJS.Timeout | undefined;

/** Never throws. `onLateStart` runs when the side comes on at a later try, for the start-up work that had to leave it out. */
export async function startAiAdoption(env: NodeJS.ProcessEnv = process.env, options: { retryMs?: number; onLateStart?: () => void } = {}, isRetry = false): Promise<void> {
  clearTimeout(retry);
  const url = env.AI_ADOPTION_DATABASE_URL?.trim();
  if (!url) return setAiAdoptionClient(null);

  const reason = await tryToConnect(url);
  if (reason === null) {
    logger.info("AI Adoption: ready");
    if (isRetry) options.onLateStart?.();
    return;
  }
  logger.error(`AI Adoption: OFF - ${reason}. The main CRM is not affected. Trying again shortly.`);
  retry = setTimeout(() => void startAiAdoption(env, options, true), options.retryMs ?? RETRY_MS);
  retry.unref();
}

/** Switches the side on and returns null, or returns why it stays off. */
async function tryToConnect(url: string): Promise<string | null> {
  if (!URL.canParse(url)) return "AI_ADOPTION_DATABASE_URL is not a valid connection URL"; // checked here so that no error can repeat the value
  let client: PrismaClient | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    client = createDatabaseClient(url, { schema: "ai_adoption" });
    const timeout = new Promise<AiAdoptionHealth>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, reason: `its database did not answer in ${CHECK_TIMEOUT_MS / 1000} seconds` }), CHECK_TIMEOUT_MS);
    });
    const health = await Promise.race([checkAiAdoption(mainClient, client), timeout]);
    if (health.ok) {
      setAiAdoptionClient(client);
      return null;
    }
    void client.$disconnect().catch(() => undefined);
    return health.reason;
  } catch (error) {
    void client?.$disconnect().catch(() => undefined);
    return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
  } finally {
    clearTimeout(timer);
  }
}

/** Switches the side off and stops trying. */
export function stopAiAdoption(): void {
  clearTimeout(retry);
  setAiAdoptionClient(null);
}
