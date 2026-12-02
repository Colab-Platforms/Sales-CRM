// Browser smoke tests. They run against a LOCAL backend + frontend wired to the ISOLATED test database (crm_iso) - never production. See README.md.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import "./env.mjs"; // local defaults (isolated DB, ports 3100/5100) when the shell sets none

// Resolve against this file, not the current directory: the VS Code extension runs from the repo root, the CLI from e2e/.
const here = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = process.env.E2E_FRONTEND_URL ?? "http://localhost:3100";
const API = process.env.E2E_API_URL ?? "http://localhost:5100/api";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "") && !process.env.E2E_ALLOW_ANY_DB) {
  throw new Error("GUARD: set DATABASE_URL to the isolated test database (…@127.0.0.1:5544/crm_iso). E2E seeds users and must never touch a real database.");
}

// The backend loads backend/.env, which on a developer machine holds REAL keys. Values in the process environment win over .env, so the backend that e2e starts gets
// every external-service credential blanked: a test can never reach real Cashfree/Shiprocket/WhatsApp/Shopify/CallerDesk/Plivo/AI services. A feature that needs one fails
// visibly instead of spending money or messaging someone. Mock the service in the test if you need it.
const EXTERNAL_SERVICE_KEYS = [
  "CALLERDESK_BASE_URL", "CALLERDESK_API_KEY", "CALLERDESK_API_SECRET",
  "SHOPIFY_STORE_DOMAIN", "SHOPIFY_ACCESS_TOKEN", "SHOPIFY_WEBHOOK_SECRET",
  "CASHFREE_API_URL", "CASHFREE_BASE_URL", "CASHFREE_CLIENT_ID", "CASHFREE_CLIENT_SECRET", "CASHFREE_ENV",
  "SHIPROCKET_API_URL", "SHIPROCKET_EMAIL", "SHIPROCKET_PASSWORD", "SHIPROCKET_PICKUP_LOCATION", "SHIPROCKET_WEBHOOK_SECRET",
  "WHATSAPP_PROVIDER", "AISENSY_SOURCE_NUMBER", "WHATSAPP_AI_SENSY_API_URL", "WHATSAPP_AI_SENSY_PROJECT_API_KEY", "WHATSAPP_AI_SENSY_PROJECT_ID", "AISENSY_API_KEY", "AISENSY_WEBHOOK_SECRET",
  "DEEPGRAM_API_KEY", "GEMINI_API_KEY", "GOOGLE_MAPS_API_KEY",
  "PLIVO_APP_ID", "PLIVO_AUTH_ID", "PLIVO_AUTH_TOKEN",
];
const NO_EXTERNAL_SERVICES: Record<string, string> = {
  ...Object.fromEntries(EXTERNAL_SERVICE_KEYS.map((k) => [k, ""])),
  SHIPROCKET_ENABLED: "false",
  DISABLE_BACKGROUND_JOBS: "true", // schedulers/syncs/reminders that would call those services
  INTEGRATION_ENCRYPTION_KEY: "e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0", // throwaway: only protects test data
  META_WEBHOOK_VERIFY_TOKEN: "e2e-throwaway",
};

export default defineConfig({
  testDir: "./tests",
  // next dev compiles each page the first time it is visited, so a multi-page journey needs more than the 30 s default.
  timeout: 90_000,
  expect: { timeout: 20_000 }, // a cold next dev server compiles each page on first visit, which can take >10 s under parallel load,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : [["list"]],
  globalSetup: "./global-setup.ts",
  use: { baseURL: FRONTEND, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // NODE_ENV is forced for the backend: backend/.env may say "production", which makes the login cookie Secure-only and breaks sign-in over plain http.
  // Start the apps unless they are already running (locally you usually have `npm run dev` going).
  webServer: process.env.E2E_NO_SERVER
    ? undefined
    : [
        { command: "npm run dev", cwd: "../backend", url: API + "/health", reuseExistingServer: true, timeout: 120_000, env: { ...NO_EXTERNAL_SERVICES, NODE_ENV: "development", PORT: new URL(API).port, NODE_OPTIONS: `--import ${pathToFileURL(path.join(here, "neon-iso.preload.mjs")).href}`, FRONTEND_URL: FRONTEND } },
        { command: `npm run dev -- -p ${new URL(FRONTEND).port}`, cwd: "../frontend", url: FRONTEND + "/login", reuseExistingServer: true, timeout: 180_000, env: { NEXT_PUBLIC_BACKEND_URL: API } },
      ],
});
