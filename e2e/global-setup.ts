// Creates one account per role (idempotent) in the isolated database and checks each can sign in through the real login API.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROLES, PASSWORD, usernameFor } from "./users";

const here = path.dirname(fileURLToPath(import.meta.url));

export default async function globalSetup() {
  // Seeding uses the backend's own Prisma client + password hashing so the accounts are exactly what the app expects.
  const tsx = path.join(here, "../backend/node_modules/.bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
  execFileSync(tsx, [path.join(here, "seed.mjs")], { stdio: "inherit", env: process.env, shell: process.platform === "win32" });
  // Fail fast, with a clear message, if the backend is not up on the isolated database or the accounts cannot sign in.
  const api = process.env.E2E_API_URL ?? "http://localhost:5000/api";
  for (const role of ROLES) {
    const res = await fetch(`${api}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: usernameFor(role), password: PASSWORD }) });
    if (!res.ok) throw new Error(`e2e login failed for ${role}: HTTP ${res.status} - is the backend running against crm_iso?`);
  }
}
