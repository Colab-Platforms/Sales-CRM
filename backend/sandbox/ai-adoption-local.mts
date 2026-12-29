// The whole CRM on this computer, both sides, for trying out AI Adoption: a throwaway Postgres in Docker and a pretend WhatsApp. It never reads backend/.env, never reaches the real database, and sends no real message.
//   npx tsx sandbox/ai-adoption-local.mts            start (run from backend/; the data is kept for the next start)
//   npx tsx sandbox/ai-adoption-local.mts --reset    the same, from an empty database
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { createWriteStream, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import pg from "pg";

const CONTAINER = "crm-ai-adoption-local";
const DB_PORT = 5545, API_PORT = 5055, WEB_PORT = 3055;
const WEB = `http://localhost:${WEB_PORT}`;
const API = `http://localhost:${API_PORT}/api`;
const PASSWORD = "Local@Pass1"; // both logins, on this computer only
const DATABASE = `postgresql://postgres:local@127.0.0.1:${DB_PORT}/crm_local`;
const empty = resolve("sandbox/mock/empty.env");
const logFile = join(tmpdir(), "crm-ai-adoption-local.log");

// Before any application module is imported: never inherit a database, a key or an address.
Object.assign(process.env, {
  DOTENV_PATH: empty, DOTENV_CONFIG_PATH: empty, DOTENV_QUIET: "true",
  NODE_ENV: "test", LPL_LOCAL_DB: "true", LOCAL_DB_POOL: "5", // "a plain Postgres on 127.0.0.1", see workspace.clients.ts
  DATABASE_URL: DATABASE, DIRECT_URL: DATABASE, QUEUE_DATABASE_URL: "", AI_ADOPTION_DATABASE_URL: "",
  PORT: String(API_PORT), FRONTEND_URL: WEB, CORS_ALLOWED_ORIGINS: "", PUBLIC_BACKEND_URL: "", RENDER_EXTERNAL_URL: "",
  JWT_SECRET: "local-test-only-secret-local-test-only", INTEGRATION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), META_WEBHOOK_VERIFY_TOKEN: "local",
  WHATSAPP_PROVIDER: "", OMS_WHATSAPP_FORWARD_URL: "", SHOPIFY_SYNC_ENABLED: "false", SHIPROCKET_ENABLED: "false", CASHFREE_ENABLED: "false",
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const node = (args: string[]) => execFileSync(process.execPath, args, { stdio: ["ignore", "ignore", "inherit"] });
const isFree = (port: number) => new Promise<boolean>((done) => {
  const probe = createServer().once("error", () => done(false)).once("listening", () => probe.close(() => done(true)));
  probe.listen(port);
});

async function startDatabase(): Promise<void> {
  try {
    docker("info");
  } catch {
    throw new Error("Docker is not running. Start Docker Desktop and try again.");
  }
  const exists = () => docker("ps", "-a", "--filter", `name=^${CONTAINER}$`, "--format", "{{.Names}}") !== "";
  if (process.argv.includes("--reset") && exists()) docker("rm", "-f", "-v", CONTAINER);
  if (exists()) docker("start", CONTAINER);
  else docker("run", "-d", "--name", CONTAINER, "-e", "POSTGRES_PASSWORD=local", "-e", "POSTGRES_DB=crm_local", "-p", `127.0.0.1:${DB_PORT}:5432`, "postgres:17-alpine");
  for (let tries = 0; ; tries++) {
    try {
      return void (await query("SELECT 1"));
    } catch (error) {
      if (tries >= 60) throw error;
      await pause(500);
    }
  }
}

async function query(sql: string): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: DATABASE });
  try {
    await client.connect();
    return await client.query(sql);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Both sides' tables, one login on each, one customer in the main CRM, and the pretend WhatsApp connection. */
async function prepareData(): Promise<void> {
  node(["node_modules/prisma/build/index.js", "migrate", "deploy"]);
  if ((await query("SELECT 1 FROM users")).rowCount === 0) {
    const { prisma } = await import("../src/lib/prisma.js");
    const { hashPassword } = await import("../src/lib/password.js");
    const { encryptJson } = await import("../src/utils/crypto.js");
    const user = await prisma.user.create({ data: { name: "Main Admin", username: "main_admin", role: "ADMIN", passwordHash: await hashPassword(PASSWORD) } });
    const source = await prisma.source.create({ data: { name: "Website", type: "CSV", status: "ACTIVE" } });
    await prisma.lead.create({ data: { leadNumber: "MAIN-1", firstName: "Main CRM customer", mobile: "+919800000001", normalizedMobile: "+919800000001", sourceId: source.id, ownerId: user.id } });
    await prisma.whatsAppConfig.create({ data: { phoneNumberId: "PHONE", businessAccountId: "WABA", isActive: true, credentials: encryptJson({ accessToken: "local", appSecret: "local", verifyToken: "local" }) } });
    await prisma.$disconnect();
  }
  if ((await query("SELECT 1 FROM pg_namespace WHERE nspname = 'ai_adoption'")).rowCount === 0) {
    const { runAiAdoptionSetup } = await import("../src/modules/workspace/workspace.setup.js");
    const outFile = join(tmpdir(), `crm-ai-adoption-local-${process.pid}.env`);
    await runAiAdoptionSetup({ databaseUrl: DATABASE, directUrl: DATABASE, adminPassword: PASSWORD, outFile, apply: true, print: () => {} });
    rmSync(outFile, { force: true });
  } else {
    node(["node_modules/prisma/build/index.js", "migrate", "deploy", "--config", "prisma.ai-adoption.config.ts"]);
  }
  await query("ALTER ROLE ai_adoption_app PASSWORD 'local'");
  process.env.AI_ADOPTION_DATABASE_URL = DATABASE.replace("postgres:local", "ai_adoption_app:local");
}

/** Delivers a customer's message to the CRM the way Meta does. */
async function customerWrites(phone: string, text: string): Promise<void> {
  const message = { id: `wamid.IN${Date.now()}`, from: phone.length === 10 ? `91${phone}` : phone, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } };
  const value = { messaging_product: "whatsapp", metadata: { display_phone_number: "911", phone_number_id: "PHONE" }, messages: [message] };
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "WABA", time: Date.now(), changes: [{ field: "messages", value }] }] });
  const signature = `sha256=${createHmac("sha256", "local").update(body).digest("hex")}`;
  const response = await fetch(`${API}/webhooks/whatsapp-cloud`, { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": signature } });
  console.log(response.ok ? `[pretend WhatsApp] from ${message.from}: ${text}` : `The CRM refused it (${response.status}).`);
}

const children: ChildProcess[] = [];
let ending = false;
let databaseStarted = false; // by this run: a second start by mistake must not stop the first one's database
function end(code = 0): void {
  if (ending) return;
  ending = true;
  for (const child of children) {
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else child.kill();
    } catch { /* it has already stopped */ }
  }
  if (databaseStarted) {
    try {
      docker("stop", CONTAINER);
    } catch { /* it has already stopped */ }
    console.log("Stopped. The test data is kept.");
  }
  process.exit(code);
}

function start(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  createInterface({ input: child.stdout! }).on("line", (line) => {
    log.write(`${line}\n`);
    if (line.startsWith("[pretend WhatsApp]") || line.includes("AI Adoption:")) console.log(line);
  });
  child.stderr!.pipe(log, { end: false });
  child.on("exit", () => {
    if (ending) return;
    console.error(`The ${name} stopped. The reason is at the end of ${logFile}`);
    end(1);
  });
}

async function waitFor(url: string): Promise<void> {
  for (let tries = 0; tries < 240; tries++) {
    if (await fetch(url).then(() => true, () => false)) return;
    await pause(500);
  }
  throw new Error(`${url} did not start. See ${logFile}`);
}

const log = createWriteStream(logFile);
process.on("SIGINT", () => end());
process.on("SIGTERM", () => end());
try {
  for (const port of [API_PORT, WEB_PORT]) if (!(await isFree(port))) throw new Error(`Port ${port} is in use. Is the local test already running in another window?`);
  console.log("Starting the test database...");
  databaseStarted = true;
  await startDatabase();
  console.log("Preparing the tables...");
  await prepareData();
  console.log("Starting the CRM (the first page takes a little longer)...");
  start("backend", ["--import", "tsx", "--import", "./sandbox/mock/whatsapp-mock.preload.mjs", "src/server.ts"], process.cwd(), process.env);
  start("frontend", ["node_modules/next/dist/bin/next", "dev", "-p", String(WEB_PORT)], resolve("../frontend"), { ...process.env, NODE_ENV: "development", NEXT_PUBLIC_BACKEND_URL: API });
  await waitFor(`${API}/health`);
  await waitFor(`${WEB}/login`);
  console.log(`
Ready: ${WEB}
  AI Adoption:  AI_ADAPTION / ${PASSWORD}
  Main CRM:     main_admin / ${PASSWORD}

To write as a customer, type a phone number and a message here, for example:  9876543210 STOP
Ctrl+C stops everything. Server log: ${logFile}
`);
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const match = /^\+?(\d{10,15})\s+(.+)$/.exec(line.trim());
    if (match) customerWrites(match[1]!, match[2]!).catch((error) => console.error(String(error)));
    else if (line.trim()) console.log("Type a phone number, a space and the message, for example:  9876543210 STOP");
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  end(1);
}
