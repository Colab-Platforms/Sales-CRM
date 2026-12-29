// One Prisma client per side. The main client always exists. The AI Adoption client exists only while the feature is on (workspace.startup.ts), and connects as a database role that can use only the
// ai_adoption tables - so even a mistake in the code cannot reach the main CRM's data from that side.
import "dotenv/config";
import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaClient } from "../../../generated/prisma/client.js";
import { ApiError } from "../../utils/apiError.js";
import { tagDatabaseErrors } from "../../utils/errorOrigin.js";
import STATUS_CODES from "../../utils/statusCodes.js";
import { isAiAdoption, type Workspace } from "./workspace.context.js";

// The local sandbox and the database tests use a plain Postgres on loopback, without a Neon WebSocket proxy. The adapter for it is a dev dependency, so it is only ever loaded there.
const useLocalPg = process.env.NODE_ENV === "test" && process.env.LPL_LOCAL_DB === "true";
const localPg = useLocalPg ? await import("@prisma/adapter-pg") : null;

/**
 * Bounded wait for a connection: a suspended Neon compute wakes in a few seconds, so 15 s is generous, and a database that stays unreachable fails (webhook senders then get a 5xx and retry) instead
 * of every request hanging with no timeout, which is the pg Pool default.
 * tagDatabaseErrors marks every error leaving the database layer, so an outside provider's network error is never mistaken for a database failure (utils/errorOrigin.ts).
 */
export function createDatabaseClient(url: string, options: { schema?: string; max?: number } = {}): PrismaClient {
  const schema = options.schema ? { schema: options.schema } : undefined;
  if (localPg) {
    if (new URL(url).hostname !== "127.0.0.1") throw new Error("LPL local tests require a loopback database.");
    const max = options.max ?? (Number(process.env.LOCAL_DB_POOL) || 1); // the embedded sandbox database allows one connection only
    return new PrismaClient({ adapter: tagDatabaseErrors(new localPg.PrismaPg({ connectionString: url, max, connectionTimeoutMillis: 15_000 }, schema)) });
  }
  return new PrismaClient({ adapter: tagDatabaseErrors(new PrismaNeon({ connectionString: url, connectionTimeoutMillis: 15_000, ...(options.max ? { max: options.max } : {}) }, schema)) });
}

export const mainClient = createDatabaseClient(`${process.env.DATABASE_URL}`);
let aiAdoptionClient: PrismaClient | null = null;

/** null switches AI Adoption off. */
export function setAiAdoptionClient(client: PrismaClient | null): void {
  aiAdoptionClient = client;
}

export const isAiAdoptionEnabled = (): boolean => aiAdoptionClient !== null;

/** For the few settings both sides share, which are saved in the main CRM only (the WhatsApp connection): `db` as it is on the main side, the main database on the AI Adoption side. */
export const mainDatabase = <T extends object>(db: T): T | PrismaClient => (isAiAdoption() ? mainClient : db);

export function clientFor(workspace: Workspace): PrismaClient {
  if (workspace === "main") return mainClient;
  if (!aiAdoptionClient) throw new ApiError("AI Adoption is not available right now.", STATUS_CODES.SERVICE_UNAVAILABLE);
  return aiAdoptionClient;
}
