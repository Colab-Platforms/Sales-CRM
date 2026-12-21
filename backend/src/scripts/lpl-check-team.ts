import { prisma } from "../lib/prisma.js";
import { lplTeam } from "../modules/lead/lpl/lpl.routing.js";
import { LplError } from "../modules/lead/lpl/lpl.rows.js";

try {
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const team = await lplTeam(tx);
    team.handoffTargets();
  }, { timeout: 15_000 });
  console.log("Matched active CRM accounts for Aditya Tarkar, Yash, Arun and Chetan (read-only).");
} catch (error) {
  console.error(error instanceof LplError ? error.message : "Could not check LPL staff in the configured database.");
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
