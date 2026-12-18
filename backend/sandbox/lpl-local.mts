/** Run with npm run lpl:local. --check exercises both imports and exits without starting the UI. */
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import express from "express";
import cors from "cors";

const checkOnly = process.argv.includes("--check");
const host = "127.0.0.1";
const webPort = 3102;
const apiPort = 5102;
const web = "http://" + host + ":" + webPort;
const api = "http://" + host + ":" + apiPort + "/api";
const empty = resolve("sandbox/mock/empty.env");

// Configure this process before importing any application module. Never inherit a database or callback URL.
Object.assign(process.env, {
  DOTENV_PATH: empty, DOTENV_CONFIG_PATH: empty, DOTENV_QUIET: "true",
  NODE_ENV: "test", LPL_LOCAL_DB: "true", LPL_SYNC_ENABLED: "true",
  DISABLE_BACKGROUND_JOBS: "true", PUBLIC_BACKEND_URL: "", RENDER_EXTERNAL_URL: "",
  DIRECT_URL: "", QUEUE_DATABASE_URL: "", FRONTEND_URL: web,
  JWT_SECRET: randomBytes(32).toString("hex"),
});

const db = await PGlite.create();
const socket = new PGLiteSocketServer({ db, host, port: 0 });
await socket.start();
const conn = socket.getServerConn();
assert.match(conn, /^127\.0\.0\.1:\d+$/);
process.env.DATABASE_URL = "postgresql://postgres@" + conn + "/postgres";

const { prisma } = await import("../src/lib/prisma.js");
const { default: routes } = await import("../src/routes.js");
const { hashPassword } = await import("../src/lib/password.js");
const { errorHandler } = await import("../src/middlewares/errorHandler.js");
const { lplStatus, parseLplRows } = await import("../src/modules/lead/lpl/lpl.rows.js");
const { reconcileLpl } = await import("../src/modules/lead/lpl/lpl.sync.js");

const app = express();
app.use(cors({ origin: web, credentials: true }));
app.use(express.json());
// The sandbox accepts only reads, local login and manual LPL sync.
app.use((req, res, next) => {
  if (req.method === "GET" || (req.method === "POST" && ["/api/auth/login", "/api/auth/refresh", "/api/auth/logout", "/api/lead/lpl/sync"].includes(req.path))) {
    next();
  } else {
    res.status(403).json({ message: "This action is disabled in the local LPL test." });
  }
});
app.use("/api", routes);
app.use(errorHandler);

async function verify(username: string, password: string) {
  const login = await fetch(api + "/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }),
  });
  assert.equal(login.status, 200, "Local admin login failed.");
  const headers = { Authorization: "Bearer " + (await login.json()).data.accessToken };
  async function request(path: string, method = "GET") {
    const response = await fetch(api + path, { method, headers });
    if (!response.ok) throw new Error("Local " + path + " failed (HTTP " + response.status + ").");
    return (await response.json()).data;
  }
  await request("/lead/lpl/sync", "POST");
  const { report } = await request("/lead/lpl");
  const leads = await request("/lead/leads?page=1&limit=20");
  assert.equal(leads.pagination.total, report.created);
  assert.ok(report.created > 0, "LPL has no importable rows.");
  const first = await request("/lead/leads/" + leads.data[0].id);
  assert.ok(first.importData?.lpl?.timestamp && first.mobile);
  assert.equal(first.workingStatus, lplStatus(first.importData.lpl.status) ?? "NEW");
  assert.equal(leads.data[0].lplStatus, first.importData.lpl.status);
  const dispositions = await prisma.lead.count({ where: { workingStatus: { not: "NEW" } } });
  const withStatus = await prisma.lead.count({ where: { importData: { path: ["lpl", "status"], not: "" } } });
  console.log("Sheet dispositions:", withStatus, "| Mapped to a non-new CRM status:", dispositions);
  console.log("Visible in Admin Leads:", report.created, "| Rows to check:", report.issues.length);
  await request("/lead/lpl/sync", "POST");
  const repeated = await request("/lead/lpl");
  const after = await request("/lead/leads?page=1&limit=20");
  assert.equal(after.pagination.total, report.created + repeated.report.created);
  assert.ok(repeated.report.skipped + repeated.report.updated >= report.created, "The sheet changed during the replay check. Rerun the test.");
  console.log("Second sync added:", repeated.report.created, "| Already seen:", repeated.report.skipped);
  if (checkOnly) await verifyEdits(first.sourceId);
}

async function verifyEdits(sourceId: string) {
  const header = ["Timestamp", "Name", "Shop Name", "Mobile", "WhatsApp", "Shop Kind", "State", "City", "Monthly Order Amount", "Status", "GST Number", "Question"];
  const row = (values: string[]) => ({ values: values.map(formattedValue => ({ formattedValue })) });
  const sample = ["test-stamp", "Test Person", "First shop", "9876543210", "", "", "", "Goa", "", "Ringing", "", "Pricing"];
  const sync = (cells: string[]) => prisma.$transaction(tx =>
    reconcileLpl(tx, sourceId, parseLplRows([row(header), row(cells)], "test-sheet")));
  assert.equal((await sync(sample)).created, 1);
  const original = await prisma.lead.findFirstOrThrow({ where: { firstName: "Test", lastName: "Person", requirement: "Pricing" } });
  const edited = sample.with(3, "9988776655").with(9, "Not Interested").with(11, "");
  assert.equal((await sync(edited)).updated, 1);
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: original.id } });
  assert.equal(lead.workingStatus, "NOT_INTERESTED");
  assert.equal(lead.mobile, "+919988776655");
  assert.equal(lead.requirement, null);
  await prisma.lead.update({ where: { id: lead.id }, data: { workingStatus: "INTERESTED" } });
  assert.equal((await sync(edited.with(2, "Second shop"))).updated, 1);
  const final = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } });
  assert.equal(final.workingStatus, "INTERESTED");
  assert.equal((final.importData as { lpl: { shopName: string } }).lpl.shopName, "Second shop");
  console.log("Verified phone, disposition, cleared question and shop edits on the same local CRM lead.");
}

async function run() {
  console.log("Preparing temporary local PostgreSQL…");
  const schema = execFileSync(process.execPath, [
    "node_modules/prisma/build/index.js", "migrate", "diff", "--from-empty", "--to-schema", "prisma/schema", "--script",
  ], { encoding: "utf8", maxBuffer: 8_000_000 });
  await db.exec(schema);
  const username = "lpl-admin";
  const password = randomBytes(12).toString("hex");
  await prisma.user.create({ data: { name: "Local Admin", username, passwordHash: await hashPassword(password), role: "ADMIN" } });
  const server = app.listen(apiPort, host);
  try {
    await once(server, "listening");
    await verify(username, password);
    if (checkOnly) return;
    console.log("Local CRM:", web + "/login", "\nUsername:", username, "\nTemporary password:", password);
    console.log("Open Leads to inspect LPL. Ctrl+C stops the test and clears the temporary database.");
    // next build clears .next, so the preview needs its own project directory outside it.
    const preview = resolve("../frontend/.lpl-preview");
    mkdirSync(preview, { recursive: true });
    for (const file of ["app", "components", "lib", "hooks", "stores", "public", "package.json", "tsconfig.json", "postcss.config.mjs"]) {
      cpSync(resolve("../frontend", file), resolve(preview, file), { recursive: true });
    }
    const next = resolve("../frontend/node_modules/next/dist/bin/next");
    const frontend = spawn(process.execPath, [next, "dev", "--webpack", "--hostname", host, "--port", String(webPort)], {
      cwd: preview, stdio: "inherit",
      env: { ...process.env, NODE_ENV: "development", NEXT_PUBLIC_BACKEND_URL: api },
    });
    const [code] = await once(frontend, "exit");
    if (code) process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

try {
  await run();
} catch (error) {
  // Never print SQL, Google responses, keys or imported rows.
  console.error(error instanceof Error ? error.message.split("\n")[0]?.slice(0, 140) : "Local LPL test failed.");
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
  await socket.stop();
  await db.close();
}
