/** --check reads Google twice. --routing-check uses synthetic rows only, with no Google access. */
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
const routingOnly = process.argv.includes("--routing-check");
const demo = process.argv.includes("--demo");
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
  LPL_MANAGER_USERNAME: "", LPL_YASH_USERNAME: "", LPL_ARUN_USERNAME: "", LPL_CHETAN_USERNAME: "",
  DISABLE_BACKGROUND_JOBS: "true", PUBLIC_BACKEND_URL: "", RENDER_EXTERNAL_URL: "",
  DIRECT_URL: "", QUEUE_DATABASE_URL: "", FRONTEND_URL: web,
  JWT_SECRET: randomBytes(32).toString("hex"),
});

const demoPassword = randomBytes(6).toString("hex");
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
  if (demo || req.method === "GET" || (req.method === "POST" && ["/api/auth/login", "/api/auth/refresh", "/api/auth/logout", "/api/lead/lpl/sync"].includes(req.path))) {
    next();
  } else {
    res.status(403).json({ message: "This action is disabled in the local LPL test." });
  }
});
// Demo only: run the 7 PM handoff as if the next 7 PM IST had arrived. Open it in the browser.
app.get("/api/demo/handoff", async (_req, res) => {
  if (!demo) return res.sendStatus(404);
  const { handoffLpl, lplCutoff } = await import("../src/modules/lead/lpl/lpl.routing.js");
  const moved = await handoffLpl(new Date(lplCutoff(new Date()).getTime() + 86_400_000));
  res.json({ moved });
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
  const mapped = lplStatus(first.importData.lpl.status);
  assert.equal(first.workingStatus, !mapped || mapped === "NEW" ? "ASSIGNED" : mapped);
  assert.equal(leads.data[0].lplStatus, first.importData.lpl.status);
  const dispositions = await prisma.lead.count({ where: { workingStatus: { notIn: ["NEW", "ASSIGNED"] } } });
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

async function seedStaff() {
  const passwordHash = demo ? await hashPassword(demoPassword) : undefined;
  const create = (name: string, role: "SALESPERSON" | "MANAGER" = "SALESPERSON") =>
    prisma.user.create({ data: { name, role, passwordHash, username: "test-" + name.split(" ")[0].toLowerCase() } });
  return {
    manager: await create("Aditya Tarkar", "MANAGER"), yash: await create("Yash"),
    arun: await create("Arun Kumar"), chetan: await create("Chetan"),
  };
}

async function verifyRouting({ manager, yash, arun, chetan }: Awaited<ReturnType<typeof seedStaff>>) {
  const { handoffLpl, lplCutoff, lplProvider, lplWorkDay } = await import("../src/modules/lead/lpl/lpl.routing.js");
  const { default: LeadService } = await import("../src/modules/lead/lead.service.js");
  const service = new LeadService();
  const source = await prisma.source.create({ data: { code: lplProvider, name: "Local LPL", type: "API" } });
  const row = (cells: string[]) => ({ values: cells.map(formattedValue => ({ formattedValue })) });
  const header = row(["Timestamp", "Name", "Shop Name", "Mobile", "WhatsApp", "Shop Kind", "State", "City", "Monthly Order Amount", "Status", "GST Number", "Question"]);
  const names = ["Ringing", "Catalogue", "Blank", "Busy", "Manual", "Customer", "Sheet", "Override"];
  const input = parseLplRows([header, ...names.map((name, i) => row([
    "stamp-" + i, name, "", "987654321" + i, "", "", "", "", "", name === "Sheet" ? "Ringing" : "",
  ]))], "local");
  const sync = () => prisma.$transaction(tx => reconcileLpl(tx, source.id, input));
  assert.equal((await sync()).created, names.length);
  const read = async () => Object.fromEntries((await prisma.lead.findMany({
    include: { assignments: { where: { isCurrent: true } } },
  })).map(l => [l.firstName, l]));
  const before = await read();
  for (const name of names) {
    assert.equal(before[name].ownerId, yash.id);
    assert.equal(before[name].assignedManagerId, manager.id);
    assert.equal(before[name].workingStatus, name === "Sheet" ? "RINGING" : "ASSIGNED");
  }
  await service.updateLead(yash, before.Ringing.id, { workingStatus: "RINGING" });
  await service.updateLead(yash, before.Catalogue.id, { workingStatus: "CATALOG_SENT" });
  await service.updateLead(yash, before.Busy.id, { workingStatus: "BUSY" });
  await service.updateLead(manager, before.Override.id, { workingStatus: "RINGING" });
  await prisma.lead.update({ where: { id: before.Customer.id }, data: { lifecycleStage: "CUSTOMER" } });
  await prisma.$transaction(async tx => {
    const lead = before.Manual;
    await service.bulkAssignLeadsToSalesperson(tx, [{ lead, salesperson: arun, groupId: null }], manager.id, "MANUAL");
    await service.bulkAssignLeadsToSalesperson(tx, [{ lead: { ...lead, ownerId: arun.id }, salesperson: yash, groupId: null }], manager.id, "MANUAL");
  });
  const handoffTime = new Date(lplCutoff(new Date()).getTime() + 86_400_000);
  assert.equal(await handoffLpl(new Date(handoffTime.getTime() - 1)), 0);
  await prisma.user.update({ where: { id: arun.id }, data: { status: "INACTIVE" } });
  await assert.rejects(handoffLpl(handoffTime), /LPL_ARUN_USERNAME/);
  assert.equal(await prisma.lead.count({ where: { ownerId: yash.id } }), names.length);
  await prisma.user.update({ where: { id: arun.id }, data: { status: "ACTIVE" } });
  assert.equal(await handoffLpl(handoffTime), 5);
  assert.equal(await handoffLpl(handoffTime), 0);
  assert.equal((await sync()).created, 0);
  const after = await read();
  for (const name of names) {
    const expected = ["Ringing", "Catalogue", "Busy", "Sheet"].includes(name) ? arun : name === "Blank" ? chetan : yash;
    assert.equal(after[name].ownerId, expected.id, name);
    assert.equal(after[name].assignedManagerId, manager.id);
    assert.deepEqual(after[name].assignments.map(a => a.userId), [expected.id]);
  }
  assert.equal(after.Catalogue.workingStatus, "CATALOG_SENT");
  assert.equal(after.Ringing.workingStatus, "RINGING");
  assert.equal(after.Blank.bucketDoneAt, null);
  assert.equal(after.Blank.bucketDate.getTime(), lplWorkDay(handoffTime).getTime());
  console.log("Passed local LPL intake, 7 PM routing, overrides, repeat run and sync replay.");
  await verifyEdits(source.id);
}

async function seedDemoLeads() {
  const source = await prisma.source.create({ data: { code: "GOOGLE_SHEETS_LPL", name: "Local LPL", type: "API" } });
  const header = ["Timestamp", "Name", "Shop Name", "Mobile", "WhatsApp", "Shop Kind", "State", "City", "Monthly Order Amount", "Status", "GST Number", "Question"];
  const row = (cells: string[]) => ({ values: cells.map(formattedValue => ({ formattedValue })) });
  const names = ["Demo One", "Demo Two", "Demo Three", "Demo Four", "Demo Five", "Demo Six"];
  const rows = names.map((name, i) => row(["demo-" + i, name, "Shop " + i, "98765432" + String(10 + i), "", "Retail", "Goa", "Panaji", "", "", "", "Bulk prices?"]));
  const report = await prisma.$transaction(tx => reconcileLpl(tx, source.id, parseLplRows([row(header), ...rows], "demo")));
  console.log("Seeded", report.created, "demo leads, all assigned to Yash under Aditya Tarkar.");
}

/** Leads for checking "I'm Interested" on the Leads page. The names say what each one is. */
async function seedWhatsAppLeads() {
  const { recordDistributorInterest } = await import("../src/modules/whatsapp/whatsapp.followup.service.js");
  const csv = await prisma.source.create({ data: { name: "CSV Import", type: "CSV" } });
  const whatsapp = await prisma.source.create({ data: { name: "WhatsApp Inbound", type: "WHATSAPP" } });
  const samples = [
    { name: "Tapped FromCsv", sourceId: csv.id, tapped: true, cart: false },
    { name: "Tapped AbandonedCart", sourceId: csv.id, tapped: true, cart: true },
    { name: "NoTap FromCsv", sourceId: csv.id, tapped: false, cart: false },
    { name: "NoTap AbandonedCart", sourceId: csv.id, tapped: false, cart: true },
    { name: "NoTap WroteOnWhatsApp", sourceId: whatsapp.id, tapped: false, cart: false },
  ];
  for (const [i, sample] of samples.entries()) {
    const [firstName, lastName] = sample.name.split(" ");
    const mobile = "+91900000000" + i;
    const { id: leadId } = await prisma.lead.create({ data: { leadNumber: "WA-DEMO-" + i, firstName, lastName, mobile, normalizedMobile: mobile, sourceId: sample.sourceId } });
    if (sample.cart) await prisma.abandonment.create({ data: { leadId, type: "CHECKOUT", detectedAt: new Date() } });
    if (!sample.tapped) continue;
    const text = "Yes, I'm Interested";
    await prisma.whatsAppConversation.create({ data: { leadId, provider: "META" } });
    const message = await prisma.whatsAppMessage.create({ data: { leadId, provider: "META", providerMessageId: "demo-" + i, direction: "INBOUND", messageType: "INTERACTIVE", status: "RECEIVED", body: text, interactive: { kind: "BUTTON_REPLY", text, payload: "DISTRIBUTOR_INTERESTED" }, receivedAt: new Date() } });
    await recordDistributorInterest(prisma, { leadId, messageId: message.id, text });
  }
  console.log("Seeded", samples.length, "WhatsApp demo leads.");
}

async function run() {
  console.log("Preparing temporary local PostgreSQL…");
  const schema = execFileSync(process.execPath, [
    "node_modules/prisma/build/index.js", "migrate", "diff", "--from-empty", "--to-schema", "prisma/schema", "--script",
  ], { encoding: "utf8", maxBuffer: 8_000_000 });
  await db.exec(schema);
  const staff = await seedStaff();
  if (routingOnly) {
    await verifyRouting(staff);
    return;
  }
  const username = "lpl-admin";
  const password = randomBytes(12).toString("hex");
  await prisma.user.create({ data: { name: "Local Admin", username, passwordHash: await hashPassword(password), role: "ADMIN" } });
  const server = app.listen(apiPort, host);
  try {
    await once(server, "listening");
    if (demo) {
      await seedDemoLeads();
      await seedWhatsAppLeads();
    } else await verify(username, password);
    if (checkOnly) return;
    console.log("Local CRM:", web + "/login", "\nUsername:", username, "\nTemporary password:", password);
    if (demo) console.log("Staff logins (same password for all):", demoPassword, "\n  test-aditya (manager) | test-yash | test-arun | test-chetan",
      "\nRun the 7 PM handoff by opening:", api + "/demo/handoff");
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
