// Browser smoke tests. They run against a LOCAL backend + frontend wired to the ISOLATED test database (crm_iso) - never production. See README.md.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const FRONTEND = process.env.E2E_FRONTEND_URL ?? "http://localhost:3000";
const API = process.env.E2E_API_URL ?? "http://localhost:5000/api";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "") && !process.env.E2E_ALLOW_ANY_DB) {
  throw new Error("GUARD: set DATABASE_URL to the isolated test database (…@127.0.0.1:5544/crm_iso). E2E seeds users and must never touch a real database.");
}

export default defineConfig({
  testDir: "./tests",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : [["list"]],
  globalSetup: "./global-setup.ts",
  use: { baseURL: FRONTEND, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // Start the apps unless they are already running (locally you usually have `npm run dev` going).
  webServer: process.env.E2E_NO_SERVER
    ? undefined
    : [
        { command: "npm run dev", cwd: "../backend", url: API + "/health", reuseExistingServer: true, timeout: 120_000, env: { PORT: new URL(API).port, NODE_OPTIONS: `--import ${pathToFileURL(path.resolve("neon-iso.preload.mjs")).href}`, FRONTEND_URL: FRONTEND } },
        { command: `npm run dev -- -p ${new URL(FRONTEND).port}`, cwd: "../frontend", url: FRONTEND + "/login", reuseExistingServer: true, timeout: 180_000, env: { NEXT_PUBLIC_BACKEND_URL: API } },
      ],
});
