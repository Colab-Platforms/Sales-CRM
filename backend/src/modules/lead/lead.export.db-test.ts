// LEAD DOWNLOAD (Excel / CSV) over HTTP through the REAL lead router, on real tables (isolated crm_iso only; committed throwaway data, removed afterwards).
// The promise under test: whatever filters are set, the file holds exactly the leads the Leads page lists for them, in the same order, for each role.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { parse } from "csv-parse/sync";
import ExcelJS from "exceljs";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { signToken } from "../../lib/jwt.js";
import { bucketToday } from "../../lib/leadBucket.js";
import { Role } from "../../../generated/prisma/enums.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import { requestId } from "../../middlewares/requestId.js";
import leadRoutes from "./lead.routes.js";
import LeadService from "./lead.service.js";

const tag = randomUUID().slice(0, 6);
const TOKEN = `EX${tag}`;
const N = 60;
const RECORDING = `https://recordings.test/${tag}.mp3`;
let server: Server;
let base = "";
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const leadIds = Array.from({ length: N }, () => randomUUID());
const RICH = leadIds[0]!; // the lead that has everything

async function makeUser(key: string, role: Role) {
  const username = `ex-${tag}-${key}`;
  const u = await prisma.user.create({ data: { name: `EX ${key}`, username, role }, select: { id: true } });
  ids[key] = u.id;
  tokens[key] = signToken({ sub: u.id, role, username } as never);
}
const request = (who: string | null, path: string) => fetch(`${base}/lead/leads${path}`, { headers: who ? { Authorization: `Bearer ${tokens[who]}` } : {} });

/** Every lead number the Leads page lists for these filters, page by page, in its order. */
async function listed(who: string, qs: string): Promise<string[]> {
  const out: string[] = [];
  for (let page = 1; ; page++) {
    const body = (await (await request(who, `?limit=20&page=${page}&${qs}`)).json()) as any;
    assert.ok(body.success, `${qs}: ${body.message}`);
    out.push(...body.data.data.map((l: any) => l.leadNumber));
    if (page >= body.data.pagination.totalPages) return out;
  }
}
async function csv(who: string, qs: string): Promise<Record<string, string>[]> {
  const res = await request(who, `/export?format=csv&${qs}`);
  assert.equal(res.status, 200, qs);
  return parse(await res.text(), { columns: true, bom: true }) as Record<string, string>[];
}
const numbers = (rows: Record<string, string>[]) => rows.map((r) => r["Lead number"]!);

before(async () => {
  const r = await prisma.$queryRaw<{ current_database: string }[]>`select current_database()::text as current_database`;
  if (r[0]?.current_database !== "crm_iso") throw new Error(`GUARD: only runs on crm_iso (got ${r[0]?.current_database})`);
  for (const [key, role] of [["admin", Role.ADMIN], ["m1", Role.MANAGER], ["m2", Role.MANAGER], ["s1", Role.SALESPERSON], ["s2", Role.SALESPERSON], ["hr", Role.HR]] as const) await makeUser(key, role);
  for (const k of ["src1", "src2"]) ids[k] = (await prisma.source.create({ data: { name: `EX ${k} ${tag}`, code: `EX_${k}_${tag}`.toUpperCase() }, select: { id: true } })).id;
  ids.segment = (await prisma.segment.create({ data: { name: `Diwali ${tag}`, nameKey: `diwali ${tag}` }, select: { id: true } })).id;
  ids.outcome = (await prisma.callOutcome.create({ data: { name: `Interested ${tag}`, code: `EX_${tag}`.toUpperCase(), category: "INTERESTED" }, select: { id: true } })).id;

  const statuses = ["ASSIGNED", "RINGING", "INTERESTED", "CONVERTED"];
  await prisma.lead.createMany({
    data: leadIds.map((id, i) => ({
      id,
      leadNumber: `${TOKEN}-${String(i).padStart(3, "0")}`,
      firstName: `Asha${i}`,
      lastName: i % 2 ? "Sharma" : "Verma",
      mobile: `+9177${String(i).padStart(8, "0")}`,
      normalizedMobile: `+9177${String(i).padStart(8, "0")}`,
      email: i % 3 === 0 ? `lead${i}@${tag}.test` : null,
      sourceId: i % 2 ? ids.src1! : ids.src2!,
      workingStatus: statuses[i % 4] as never,
      priority: ["LOW", "MEDIUM", "HIGH"][i % 3] as never,
      customerClass: i % 6 === 0 ? ("VIP" as never) : null,
      assignedManagerId: i < 20 ? ids.m1! : i < 40 ? ids.m2! : null,
      ownerId: i < 20 && i % 2 === 0 ? ids.s1! : i >= 20 && i < 30 ? ids.s2! : null,
      bucketDate: i % 4 === 0 ? bucketToday() : null,
      // Ten leads share each moment, as an import does: only the id then decides their order.
      createdAt: new Date(`2026-11-${String(1 + (i % 6)).padStart(2, "0")}T12:00:00+05:30`),
    })),
  });
  await prisma.leadSegment.createMany({ data: leadIds.filter((_, i) => i % 5 === 0).map((leadId) => ({ leadId, segmentId: ids.segment! })) });
  await prisma.activity.createMany({
    data: leadIds.filter((_, i) => i % 10 === 0).map((leadId, n) => ({ leadId, type: "NOTE" as never, source: "AI_AGENT" as never, title: "Interested - AI Agent", metadata: { intent: n % 2 ? "ALREADY_ORDERED" : "INTERESTED", result: "Wants a call" } })),
  });

  await prisma.lead.update({
    where: { id: RICH },
    data: {
      location: "Panaji, Goa",
      requirement: '=bulk price, "urgent"',
      orderCount: 6,
      totalOrdersValue: 12500.5,
      lastContactedAt: new Date("2026-11-20T10:00:00+05:30"),
      importData: { fields: { address: "12 Beach Road", city: "Panaji", state: "Goa", pincode: "403001" }, extra: { "Shop size": "Large" }, lpl: { shopName: "Asha Stores", gstNumber: "30ABCDE1234F1Z5", status: "Ringing" }, lastImportBatchId: "internal-batch-id" },
    },
  });
  const answered = await prisma.call.create({ data: { leadId: RICH, agentId: ids.s1!, provider: "test", direction: "OUTBOUND", status: "COMPLETED", startedAt: new Date("2026-11-20T10:00:00+05:30"), durationSeconds: 65, outcomeId: ids.outcome!, notes: "Wants 2 boxes,\nsend price list" } });
  await prisma.callRecording.create({ data: { callId: answered.id, recordingUrl: RECORDING } });
  await prisma.callTranscript.create({ data: { callId: answered.id, transcriptText: `SECRET-TRANSCRIPT-${tag}`, summary: `SECRET-SUMMARY-${tag}` } });
  await prisma.call.create({ data: { leadId: RICH, agentId: ids.s1!, provider: "test", direction: "OUTBOUND", status: "FAILED", createdAt: new Date("2026-11-18T10:00:00+05:30"), notes: "Failed to initiate call" } });
  await prisma.task.create({ data: { leadId: RICH, assignedToId: ids.s1!, createdById: ids.s1!, type: "CALLBACK", status: "PENDING", title: "Call back", description: "Call after lunch", scheduledAt: new Date("2026-12-30T15:30:00+05:30"), createdAt: new Date("2026-11-21T10:00:00+05:30") } });
  await prisma.task.create({ data: { leadId: RICH, assignedToId: ids.s1!, createdById: ids.s1!, type: "FOLLOW_UP", status: "COMPLETED", title: "Follow up", description: "Was travelling", scheduledAt: new Date("2026-11-19T15:30:00+05:30"), completedAt: new Date("2026-11-20T10:00:00+05:30"), createdAt: new Date("2026-11-17T10:00:00+05:30") } });
  // Logging a call result copies its note onto the reminder it schedules: the same words must not be listed twice.
  await prisma.task.create({ data: { leadId: RICH, assignedToId: ids.s1!, createdById: ids.s1!, type: "FOLLOW_UP", status: "CANCELLED", title: "Follow up", description: "Wants 2 boxes,\nsend price list", scheduledAt: new Date("2026-11-22T10:00:00+05:30"), createdAt: new Date("2026-11-20T10:02:00+05:30") } });
  await prisma.order.create({ data: { orderNumber: `EXO-${tag}`, leadId: RICH, source: "SALESPERSON", status: "CONFIRMED", totalAmount: 1499 } });

  const app = express();
  app.use(requestId);
  app.use(express.json());
  app.use("/lead", leadRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.close();
  await prisma.$executeRaw`DELETE FROM orders WHERE lead_id = ANY(${leadIds}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM tasks WHERE lead_id = ANY(${leadIds}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM call_transcripts WHERE call_id IN (SELECT id FROM calls WHERE lead_id = ANY(${leadIds}::uuid[]))`;
  await prisma.$executeRaw`DELETE FROM call_recordings WHERE call_id IN (SELECT id FROM calls WHERE lead_id = ANY(${leadIds}::uuid[]))`;
  await prisma.$executeRaw`DELETE FROM calls WHERE lead_id = ANY(${leadIds}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM activities WHERE lead_id = ANY(${leadIds}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM leads WHERE id = ANY(${leadIds}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM call_outcomes WHERE id = ${ids.outcome}::uuid`;
  await prisma.$executeRaw`DELETE FROM segments WHERE id = ${ids.segment}::uuid`;
  await prisma.$executeRaw`DELETE FROM sources WHERE code LIKE ${`EX_%_${tag.toUpperCase()}`}`;
  await prisma.$executeRaw`DELETE FROM users WHERE username LIKE ${`ex-${tag}-%`}`;
  await prisma.$disconnect();
});

describe("the file holds exactly the leads the page lists", () => {
  // One entry per filter of the Leads page. search=TOKEN keeps the suite to its own leads.
  const filters: Record<string, () => string> = {
    search: () => "",
    name: () => "name=sharma",
    contact: () => `contact=@${tag}.test`,
    sourceId: () => `sourceId=${ids.src1}`,
    workingStatus: () => "workingStatus=RINGING",
    priority: () => "priority=HIGH",
    segmentId: () => `segmentId=${ids.segment}`,
    customerClass: () => "customerClass=VIP",
    "assignment, unassigned": () => "assignment=UNASSIGNED",
    "assignment, with a manager": () => "assignment=ASSIGNED_TO_MANAGER",
    "assignment, with a salesperson": () => "assignment=ASSIGNED_TO_SALESPERSON",
    managerId: () => `managerId=${ids.m1}`,
    "salespersonId, one person": () => `salespersonId=${ids.s1}`,
    "salespersonId, unassigned": () => "salespersonId=NONE",
    "created dates": () => "createdFrom=2026-11-02&createdTo=2026-11-03",
    "AI Agent": () => "aiAgent=ONLY",
    "without AI Agent": () => "aiAgent=EXCLUDE",
    "AI Agent intent": () => "aiAgentIntent=ALREADY_ORDERED",
    "today's bucket": () => "bucket=TODAY",
    "several at once": () => `sourceId=${ids.src2}&managerId=${ids.m1}&priority=LOW&createdFrom=2026-11-01&createdTo=2026-11-05&name=verma`,
  };
  for (const [name, qs] of Object.entries(filters)) {
    it(name, async () => {
      const query = `search=${TOKEN}&${qs()}`;
      const onPage = await listed("admin", query);
      assert.ok(onPage.length > 0 && (name === "search" ? onPage.length === N : onPage.length < N), `the filter must narrow the list (got ${onPage.length})`);
      assert.deepEqual(numbers(await csv("admin", query)), onPage);
    });
  }
  it("reads in batches without repeating or losing a lead, even when many were created at the same moment", async () => {
    const got: string[] = [];
    for await (const batch of new LeadService().exportBatches({ id: ids.admin!, role: Role.ADMIN } as never, { search: TOKEN }, 7)) got.push(...batch.map((l) => l.leadNumber));
    assert.deepEqual(got, await listed("admin", `search=${TOKEN}`));
  });
  it("a filter that matches nothing gives a file with only the headings", async () => {
    const res = await request("admin", `/export?format=csv&search=${TOKEN}&name=nobodyatall`);
    const rows = parse(await res.text(), { bom: true }) as string[][];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]![0], "Lead number");
  });
});

describe("ticked leads: the file holds those and nothing else", () => {
  const send = (who: string | null, body: unknown) => fetch(`${base}/lead/leads/export`, { method: "POST", headers: { "Content-Type": "application/json", ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}) }, body: JSON.stringify(body) });
  const rowsOf = async (res: globalThis.Response) => numbers(parse(await res.text(), { columns: true, bom: true }) as Record<string, string>[]);
  const number = (i: number) => `${TOKEN}-${String(i).padStart(3, "0")}`;

  it("two ticked out of many from the same source: two rows, in both formats", async () => {
    const ticked = [leadIds[7]!, leadIds[1]!]; // both from src1, which has 30
    const csvFile = await send("admin", { format: "csv", leadIds: ticked });
    assert.equal(csvFile.status, 200);
    assert.deepEqual((await rowsOf(csvFile)).sort(), [number(1), number(7)]);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await (await send("admin", { format: "xlsx", leadIds: ticked })).arrayBuffer()) as never);
    assert.equal(book.getWorksheet("Leads")!.rowCount, 3, "the headings and two leads");
  });
  it("cannot reach a lead the person may not see", async () => {
    // lead 0 is s1's under m1; lead 1 is under m1 without an owner; lead 20 is s2's under m2
    const some = [leadIds[0]!, leadIds[1]!, leadIds[20]!];
    assert.deepEqual(await rowsOf(await send("s1", { format: "csv", leadIds: some })), [number(0)]);
    assert.deepEqual((await rowsOf(await send("m1", { format: "csv", leadIds: some }))).sort(), [number(0), number(1)]);
    assert.equal((await send("hr", { format: "csv", leadIds: some })).status, 403);
    assert.equal((await send(null, { format: "csv", leadIds: some })).status, 401);
  });
  it("an empty or broken selection is refused, never read as 'all leads'", async () => {
    for (const body of [{ format: "csv" }, { format: "csv", leadIds: [] }, { format: "csv", leadIds: ["x"] }, { leadIds: [leadIds[0]] }]) assert.equal((await send("admin", body)).status, 400, JSON.stringify(body));
  });
});

describe("each role gets its own leads only", () => {
  it("a manager: the leads assigned to them, also when they name another manager", async () => {
    const mine = await listed("m1", "");
    assert.equal(mine.length, 20);
    assert.deepEqual(numbers(await csv("m1", "")), mine);
    assert.deepEqual(numbers(await csv("m1", `managerId=${ids.m2}`)), mine);
  });
  it("a salesperson: the leads they own, also when they name another salesperson; no Manager column; Assigned reads New", async () => {
    const mine = await listed("s1", "");
    assert.equal(mine.length, 10);
    const rows = await csv("s1", `salespersonId=${ids.s2}`);
    assert.deepEqual(numbers(rows), mine);
    assert.ok(!("Manager" in rows[0]!));
    assert.equal(rows.find((r) => r["Lead number"] === `${TOKEN}-000`)!.Status, "New");
    assert.deepEqual(numbers(await csv("s1", "workingStatus=NEW")), await listed("s1", "workingStatus=NEW"));
  });
  it("HR and a signed-out visitor get nothing", async () => {
    assert.equal((await request("hr", "/export?format=csv")).status, 403);
    assert.equal((await request(null, "/export?format=csv")).status, 401);
  });
  it("a wrong format or an unknown filter is refused, not guessed", async () => {
    for (const qs of ["", "format=pdf", "format=csv&bogus=1", "format=csv&priority=URGENT"]) assert.equal((await request("admin", `/export?${qs}`)).status, 400, qs);
  });
});

describe("what a row says", () => {
  it("contact, location, follow-up, calls, orders and notes; and nothing from a call recording", async () => {
    const res = await request("admin", `/export?format=csv&search=${TOKEN}-000`);
    assert.match(res.headers.get("content-type")!, /text\/csv/);
    assert.match(res.headers.get("content-disposition")!, /^attachment; filename="leads-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const text = await res.text();
    const [row] = parse(text, { columns: true, bom: true }) as Record<string, string>[];
    const expected: Record<string, string> = {
      Name: "Asha0 Verma",
      Phone: "+917700000000",
      Email: `lead0@${tag}.test`,
      Location: "Panaji, Goa",
      Address: "12 Beach Road",
      City: "Panaji",
      State: "Goa",
      Pincode: "403001",
      Source: `EX src2 ${tag}`,
      Status: "Assigned",
      Priority: "Low",
      "Campaign segments": `Diwali ${tag}`,
      "Customer type": "VIP",
      Manager: "EX m1",
      Salesperson: "EX s1",
      Requirement: `'=bulk price, "urgent"`,
      "Created (IST)": "2026-11-01 12:00",
      "Last contacted (IST)": "2026-11-20 10:00",
      "Next follow-up (IST)": "2026-12-30 15:30",
      "Follow-up type": "Call back",
      "Follow-up note": "Call after lunch",
      "Follow-ups completed": "1",
      "Call attempts": "2",
      "Answered calls": "1",
      "Last call (IST)": "2026-11-20 10:00",
      "Last call result": `Interested ${tag}`,
      "Past orders": "6",
      "Past order value": "12500.5",
      "CRM orders": `EXO-${tag} (Confirmed, 1499)`,
      "AI Agent": "Interested - AI Agent",
      "WhatsApp interested": "No",
    };
    for (const [header, value] of Object.entries(expected)) assert.equal(row![header], value, header);
    // newest first; the provider's own "Failed to initiate call" is not a note anyone wrote
    assert.equal(row!.Notes, `2026-11-21 10:00, EX s1, Call back: Call after lunch | 2026-11-20 10:00, EX s1, Interested ${tag}: Wants 2 boxes, send price list | 2026-11-17 10:00, EX s1, Follow up: Was travelling`);
    assert.equal(row!["Other imported details"], "Shop name: Asha Stores | GST number: 30ABCDE1234F1Z5 | Sheet status: Ringing | Shop size: Large");
    assert.ok(!text.includes(RECORDING) && !text.includes("SECRET-"), "no recording link, transcript or summary");
  });
  it("Excel: the same rows and columns, a frozen heading row, phone numbers as text and amounts as numbers", async () => {
    const res = await request("admin", `/export?format=xlsx&search=${TOKEN}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-disposition")!, /\.xlsx"$/);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await res.arrayBuffer()) as never);
    const sheet = book.getWorksheet("Leads")!;
    const rows = await csv("admin", `search=${TOKEN}`);
    const header = (sheet.getRow(1).values as string[]).slice(1);
    assert.deepEqual(header, Object.keys(rows[0]!));
    assert.equal(sheet.rowCount, N + 1);
    assert.equal(sheet.views[0]!.state, "frozen");
    const at = (r: number, h: string) => sheet.getRow(r).getCell(header.indexOf(h) + 1).value;
    assert.deepEqual(rows.map((_, i) => at(i + 2, "Lead number")), numbers(rows));
    const rich = numbers(rows).indexOf(`${TOKEN}-000`) + 2;
    assert.equal(at(rich, "Phone"), "+917700000000");
    assert.equal(at(rich, "Past order value"), 12500.5);
    assert.equal(at(rich, "Requirement"), '=bulk price, "urgent"');
  });
});
