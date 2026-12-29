import "dotenv/config";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { clientFor, mainClient } from "../modules/workspace/workspace.clients.js";
import { currentWorkspace } from "../modules/workspace/workspace.context.js";

/** The database, as every module uses it. Each access goes to the table set of the side the current request or job belongs to: the main CRM's, or AI Adoption's (modules/workspace). */
const prisma: PrismaClient = new Proxy(mainClient, {
  get(_target, property) {
    const client = clientFor(currentWorkspace());
    const value = Reflect.get(client, property, client) as unknown;
    return typeof value === "function" ? value.bind(client) : value;
  },
});

/** What a per-database cache must be keyed by: `prisma` is one object for both sides, so on its own it would hand one side's cached rows to the other. */
export const databaseKey = (db: object): object => (db === prisma ? clientFor(currentWorkspace()) : db);

export { prisma };
