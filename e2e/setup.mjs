// One-time-per-run preparation: dependencies, isolated database (docker compose), migrations, browser. Safe to run repeatedly.
import "./env.mjs";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const run = (cmd, args, cwd = here, extraEnv = {}) => {
  console.log(`\n> ${cmd} ${args.join(" ")}   (${path.relative(path.dirname(here), cwd) || "."})`);
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, ...extraEnv }, shell: process.platform === "win32" });
  if (r.status !== 0) {
    console.error(`\nSetup step failed: ${cmd} ${args.join(" ")}`);
    process.exit(r.status ?? 1);
  }
};

if (spawnSync("docker", ["info"], { stdio: "ignore", shell: process.platform === "win32" }).status !== 0) {
  console.error("Docker is not running. Start Docker Desktop (or the docker service) and try again.");
  process.exit(1);
}
for (const dir of ["backend", "frontend"]) {
  if (!existsSync(path.join(here, "..", dir, "node_modules"))) run("npm", ["ci"], path.join(here, "..", dir));
}
run("docker", ["compose", "up", "-d", "--wait"]);
run("npx", ["prisma", "generate"], path.join(here, "../backend"));
run("npx", ["prisma", "migrate", "deploy"], path.join(here, "../backend"));
// The test accounts (one per role). Playwright seeds them too; some backend db-tests need an Admin to exist, so do it here as well.
run("npx", ["tsx", "../e2e/seed.mjs"], path.join(here, "../backend"), { NODE_OPTIONS: `--import ${pathToFileURL(path.join(here, "neon-iso.preload.mjs")).href}` });
run("npx", ["playwright", "install", "chromium"]);
console.log("\nReady. Run the tests with: npm run test   (UI mode: npm run test:ui)");
