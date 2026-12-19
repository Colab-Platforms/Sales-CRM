import "dotenv/config";
import { PrismaNeon}  from "@prisma/adapter-neon"
import { PrismaClient } from "../../generated/prisma/client.js";
import { tagDatabaseErrors } from "../utils/errorOrigin.js";

const connectionString = `${process.env.DATABASE_URL}`;

// Bounded wait for a connection: a suspended Neon compute wakes in a few seconds, so 15 s is generous, and a database that stays unreachable fails (webhook senders then get a 5xx and
// retry) instead of every request hanging with no timeout, which is the pg Pool default.
// tagDatabaseErrors marks every error leaving the database layer, so an outside provider's network error is never mistaken for a database failure (utils/errorOrigin.ts).
// The local LPL sandbox runs embedded Postgres on loopback, without a Neon WebSocket proxy.
const useLocalPg = process.env.NODE_ENV === "test" && process.env.LPL_LOCAL_DB === "true";
if (useLocalPg && new URL(connectionString).hostname !== "127.0.0.1") {
  throw new Error("LPL local tests require a loopback database.");
}
const adapter = tagDatabaseErrors(useLocalPg
  ? new (await import("@prisma/adapter-pg")).PrismaPg({ connectionString, max: 1 })
  : new PrismaNeon({ connectionString, connectionTimeoutMillis: 15_000 }));
const prisma = new PrismaClient({ adapter });

export { prisma };
