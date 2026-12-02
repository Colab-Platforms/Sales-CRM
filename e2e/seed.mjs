// Idempotently creates one e2e account per role. Refuses to run against anything but the isolated database.
// Run through the backend's tsx so its TypeScript Prisma client loads (global-setup.ts does this).
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "") && !process.env.E2E_ALLOW_ANY_DB) {
  throw new Error("GUARD: e2e seed only runs against the isolated database (…@127.0.0.1:5544/crm_iso).");
}
await import("./neon-iso.preload.mjs");
const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../backend");
const require = createRequire(path.join(backend, "package.json"));
const bcrypt = require("bcryptjs");
const { prisma } = await import(pathToFileURL(path.join(backend, "src/lib/prisma.ts")).href);

const ROLES = ["ADMIN", "MANAGER", "HR", "SALESPERSON", "RECRUITER"];
const PASSWORD = "E2e-Pass#2026";
const passwordHash = await bcrypt.hash(PASSWORD, 10);
for (const role of ROLES) {
  const username = `e2e_${role.toLowerCase()}`;
  await prisma.user.upsert({ where: { username }, update: { passwordHash, role, status: "ACTIVE" }, create: { username, name: `E2E ${role}`, role, passwordHash } });
}
// The e2e salesperson reports to the e2e manager, so manager-scoped screens (tickets, team) have something to show.
const manager = await prisma.user.findUniqueOrThrow({ where: { username: "e2e_manager" }, select: { id: true } });
await prisma.user.update({ where: { username: "e2e_salesperson" }, data: { reportingManagerId: manager.id } });
await prisma.$disconnect();
console.log(`e2e: ${ROLES.length} accounts ready`);
