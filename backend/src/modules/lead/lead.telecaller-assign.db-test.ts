// Excel import (Status + Assignment) and "Assign telecallers", on REAL tables of the ISOLATED database only (crm_iso; the test refuses to run anywhere else). Committed throwaway rows, removed afterwards.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import express from "express";
import ExcelJS from "exceljs";
import { prisma } from "../../lib/prisma.js";
import { signToken } from "../../lib/jwt.js";
import { Role } from "../../../generated/prisma/enums.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import { requestId } from "../../middlewares/requestId.js";
import leadRoutes from "./lead.routes.js";
import { leadImportService } from "./import/import.service.js";
import LeadService from "./lead.service.js";

const tag = randomUUID().replace(/\D/g, "").slice(0, 6).padEnd(6, "7");
const T = `T${tag}`; // lead first name for imported rows; also the search token
const P = `P${tag}`; // lead first name for rows created directly
const ARUN = `Arun${tag}`, CHETAN = `Chetan${tag}`, YASH = `Yash${tag}`, OLD = `Olduser${tag}`;
const phone = (i: number) => `98${tag}${String(i).padStart(2, "0")}`; // 10 digits, valid Indian mobile
let server: Server;
let base = "";
const u: Record<string, string> = {};
const tokens: Record<string, string> = {};
const groups: string[] = [];
const batches: string[] = [];
const dir = mkdtempSync(join(tmpdir(), "assign-"));

async function makeUser(key: string, name: string, role: Role, extra: Record<string, unknown> = {}) {
  const username = `ta-${tag}-${key}`;
  const row = await prisma.user.create({ data: { name, username, role, ...extra } as never, select: { id: true } });
  u[key] = row.id;
  tokens[key] = signToken({ sub: row.id, role, username } as never);
}
async function makeGroup(key: string, managerKey: string, memberKeys: string[]) {
  const g = await prisma.group.create({ data: { name: `G-${tag}-${key}`, managerId: u[managerKey]! }, select: { id: true } });
  groups.push(g.id);
  u[`group_${key}`] = g.id;
  for (const m of memberKeys) await prisma.groupMember.create({ data: { groupId: g.id, userId: u[m]!, joinedAt: new Date() } });
}
const api = async (who: string | null, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json: any = null;
  try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json };
};
async function pool(prefix: string, n: number, status: string, extra: Record<string, unknown> = {}) {
  const data = Array.from({ length: n }, (_, i) => ({ id: randomUUID(), leadNumber: `${P}-${prefix}-${i}`, firstName: P, lastName: `${prefix}${String(i).padStart(3, "0")}`, workingStatus: status as never, ...extra }));
  await prisma.lead.createMany({ data });
  return data.map((d) => d.id);
}
const owners = async (ids: string[]) => {
  const rows = await prisma.lead.findMany({ where: { id: { in: ids } }, select: { ownerId: true } });
  const out: Record<string, number> = {};
  for (const r of rows) out[r.ownerId ?? "none"] = (out[r.ownerId ?? "none"] ?? 0) + 1;
  return out;
};
const plan = (groupsBody: unknown[], confirm = false, who = "admin") => api(who, "POST", "/lead/leads/bulk/assign-plan", { groups: groupsBody, confirm });
const ALL = ["arun", "chetan", "yash"];

before(async () => {
  const r = await prisma.$queryRaw<{ current_database: string }[]>`select current_database()::text as current_database`;
  if (r[0]?.current_database !== "crm_iso") throw new Error(`GUARD: only runs on crm_iso (got ${r[0]?.current_database})`);
  await makeUser("admin", `Admin${tag}`, Role.ADMIN);
  await makeUser("m1", `Mgr1${tag}`, Role.MANAGER);
  await makeUser("m2", `Mgr2${tag}`, Role.MANAGER);
  await makeUser("arun", ARUN, Role.SALESPERSON, { reportingManagerId: undefined });
  await makeUser("chetan", CHETAN, Role.SALESPERSON);
  await makeUser("yash", YASH, Role.SALESPERSON);
  await makeUser("old", OLD, Role.SALESPERSON, { status: "INACTIVE" });
  await makeUser("hr", `Hr${tag}`, Role.HR);
  await makeGroup("g1", "m1", ["arun", "chetan"]);
  await makeGroup("g2", "m2", ["yash"]);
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
  const leads = await prisma.lead.findMany({ where: { firstName: { in: [T, P] } }, select: { id: true } });
  const ids = leads.map((l) => l.id);
  await prisma.$executeRaw`DROP TRIGGER IF EXISTS ta_fail ON lead_assignments`;
  await prisma.$executeRaw`DROP FUNCTION IF EXISTS ta_fail_fn()`;
  await prisma.$executeRaw`DELETE FROM activities WHERE lead_id = ANY(${ids}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM lead_assignments WHERE lead_id = ANY(${ids}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM lead_import_rows WHERE batch_id = ANY(${batches}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM leads WHERE id = ANY(${ids}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM lead_import_batches WHERE id = ANY(${batches}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM group_members WHERE group_id = ANY(${groups}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM groups WHERE id = ANY(${groups}::uuid[])`;
  await prisma.$executeRaw`DELETE FROM users WHERE username LIKE ${`ta-${tag}-%`}`;
  rmSync(dir, { recursive: true, force: true });
  await prisma.$disconnect();
});

// ------------------------------------------------------------------------------------------------ import
const HEADER = ["Timestamp", "Name", "Shop Name", "Mobile", "WhatsApp", "Shop Kind", "State", "City", "Status", "Assignment"];
async function sheet(name: string, rows: (string | number)[][]): Promise<string> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Leads");
  ws.addRow(HEADER);
  rows.forEach((r) => ws.addRow(r));
  const path = join(dir, name);
  await wb.xlsx.writeFile(path);
  return path;
}
const line = (i: number, status: string, assignment: string, mobile = phone(i)) => ["2026-12-01 10:00", `${T} ${i}`, `Shop ${i}`, mobile, mobile, "Retail", "Maharashtra", "Pune", status, assignment];
async function finish(batchId: string, who: any) {
  for (let i = 0; i < 100; i++) {
    const p = await leadImportService.progress(who, batchId);
    if (p.status === "COMMITTED" || p.status === "FAILED") return p;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("import did not finish");
}

describe("Excel import: Status + Assignment on real tables", () => {
  let batchId = "";
  const ADMIN = () => ({ id: u.admin!, role: Role.ADMIN, username: "x" });
  before(async () => {
    await prisma.lead.create({ data: { leadNumber: `${P}-existing`, firstName: P, mobile: phone(9), normalizedMobile: `+91${phone(9)}` } }); // a number already in the CRM
  });

  it("the preview counts statuses, telecallers, unassigned leads, warnings and duplicates", async () => {
    const file = await sheet("a.xlsx", [
      line(1, "Ringing", ARUN), line(2, "Catalog Sent", CHETAN), line(3, "Unassigned", ""), line(4, "New", YASH), line(5, "Ringing", "Zed Nobody"), line(6, "Catalog Sent", OLD),
      line(7, "https://drive.google.com/file/d/abc/view", ARUN), line(8, "Ringing", ARUN, phone(1)), line(9, "New", ""), line(10, "Ringing", ARUN, "12345"), line(11, "", ""), line(12, "Not Interested", ARUN),
    ]);
    const a = await leadImportService.analyze(ADMIN(), { path: file, originalname: "a.xlsx" });
    batchId = a.batchId;
    batches.push(batchId);
    const p = a.preview;
    assert.equal(p.totalRows, 12);
    assert.equal(p.invalidRows, 2, "the Drive-link status row and the bad phone");
    assert.equal(p.eligibleRows, 10);
    assert.deepEqual(Object.fromEntries(p.statusColumn.counts.map((c) => [c.status, c.count])), { RINGING: 3, CATALOG_SENT: 2, NEW: 4, NOT_INTERESTED: 1 });
    assert.equal(p.statusColumn.invalidRows, 1);
    assert.deepEqual(Object.fromEntries(p.assignmentColumn.counts.map((c) => [c.name, c.count])), { [ARUN]: 3, [CHETAN]: 1, [YASH]: 1 });
    assert.equal(p.assignmentColumn.unassigned, 5);
    assert.equal(p.assignmentColumn.invalidRows, 2, "an unknown name and an inactive telecaller are warnings");
    assert.deepEqual(p.duplicates, { existingInCrm: 1, repeatedInFile: 1 }, "info only");
    assert.ok(!a.unrecognized.includes("Status") && !a.unrecognized.includes("Assignment"));
  });

  it("imports with Status and Assignment: statuses stored, owners/groups/managers set, unknown telecaller unassigned, only the 2 invalid rows rejected", async () => {
    const s = await leadImportService.start(ADMIN(), batchId);
    assert.ok(["PROCESSING", "COMMITTED"].includes(s.status));
    const done = await finish(batchId, ADMIN());
    assert.equal(done.status, "COMMITTED");
    assert.equal(done.created, 10);
    assert.equal(done.failed, 2);
    const leads = await prisma.lead.findMany({ where: { importBatchId: batchId }, select: { lastName: true, firstName: true, workingStatus: true, ownerId: true, groupId: true, assignedManagerId: true, importData: true } });
    const by = (i: number) => leads.find((l) => l.lastName === String(i))!;
    assert.deepEqual([by(1).workingStatus, by(1).ownerId, by(1).groupId, by(1).assignedManagerId], ["RINGING", u.arun, u.group_g1, u.m1]);
    assert.deepEqual([by(2).workingStatus, by(2).ownerId], ["CATALOG_SENT", u.chetan], "Catalog Sent persisted");
    assert.deepEqual([by(3).workingStatus, by(3).ownerId], ["NEW", null], "Unassigned -> New, nobody");
    assert.deepEqual([by(4).workingStatus, by(4).ownerId, by(4).groupId, by(4).assignedManagerId], ["ASSIGNED", u.yash, u.group_g2, u.m2], "a New lead with a telecaller is ASSIGNED underneath");
    assert.deepEqual([by(5).workingStatus, by(5).ownerId], ["RINGING", null], "unknown telecaller: unassigned, status kept");
    assert.deepEqual([by(6).workingStatus, by(6).ownerId], ["CATALOG_SENT", null], "inactive telecaller: unassigned, status kept");
    assert.deepEqual([by(12).workingStatus, by(12).ownerId], ["NOT_INTERESTED", u.arun]);
    assert.equal(by(11).workingStatus, "NEW");
    assert.equal((by(5).importData as any).extra.Assignment, "Zed Nobody", "the file's text stays on the lead");
    assert.equal(leads.filter((l) => l.lastName === "8").length, 1, "the repeated number is still its own lead (existing rule)");
    const history = await prisma.leadAssignment.findMany({ where: { lead: { importBatchId: batchId } }, select: { userId: true, isCurrent: true, assignedById: true } });
    assert.equal(history.length, 5, "one current assignment row per assigned lead");
    assert.ok(history.every((h) => h.isCurrent && h.assignedById === u.admin));
    const failed = await prisma.leadImportRow.findMany({ where: { batchId, status: "FAILED" }, select: { reason: true } });
    assert.equal(failed.length, 2);
    assert.ok(failed.some((f) => /not a lead status/.test(f.reason ?? "")));
  });

  it("a Manager's import: only their own team's telecallers can be named; the others' leads go to the manager", async () => {
    const file = await sheet("m.xlsx", [line(21, "Ringing", ARUN), line(22, "Ringing", YASH), line(23, "New", "")]);
    const me = { id: u.m1!, role: Role.MANAGER, username: "m1" };
    const a = await leadImportService.analyze(me, { path: file, originalname: "m.xlsx" });
    batches.push(a.batchId);
    assert.deepEqual(a.preview.assignmentColumn.counts.map((c) => [c.name, c.count]), [[ARUN, 1]]);
    assert.equal(a.preview.assignmentColumn.invalidRows, 1, "Yash is in another team: a warning");
    await leadImportService.start(me, a.batchId);
    await finish(a.batchId, me);
    const rows = await prisma.lead.findMany({ where: { importBatchId: a.batchId }, select: { lastName: true, ownerId: true, assignedManagerId: true, workingStatus: true } });
    const by = (i: number) => rows.find((l) => l.lastName === String(i))!;
    assert.deepEqual([by(21).ownerId, by(21).assignedManagerId, by(21).workingStatus], [u.arun, u.m1, "RINGING"]);
    assert.deepEqual([by(22).ownerId, by(22).assignedManagerId, by(22).workingStatus], [null, u.m1, "RINGING"]);
  });

  it("a Tagging file (no Status/Assignment) imports exactly as before", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("L");
    ws.addRow(["Name", "Mobile", "Tagging", "Feedback"]);
    ws.addRow([`${T} 31`, phone(31), "Ringing", "Interested"]);
    ws.addRow([`${T} 32`, phone(32), "Member busy", ""]);
    ws.addRow([`${T} 33`, phone(33), "", ""]);
    const path = join(dir, "t.xlsx");
    await wb.xlsx.writeFile(path);
    const a = await leadImportService.analyze(ADMIN(), { path, originalname: "t.xlsx" });
    batches.push(a.batchId);
    assert.equal(a.preview.statusColumn.strict, false);
    await leadImportService.start(ADMIN(), a.batchId);
    await finish(a.batchId, ADMIN());
    const rows = await prisma.lead.findMany({ where: { importBatchId: a.batchId }, select: { lastName: true, workingStatus: true, ownerId: true } });
    assert.deepEqual(rows.sort((x, y) => (x.lastName! < y.lastName! ? -1 : 1)).map((r) => [r.workingStatus, r.ownerId]), [["RINGING", null], ["NEW", null], ["NEW", null]]);
  });
});

// ------------------------------------------------------------------------------------------------ assignment
describe("Assign telecallers on real tables", () => {
  it("preview changes nothing; 120 Ringing leads over 3 telecallers = 40/40/40, one history row each, group and manager follow", async () => {
    const ids = await pool("ring", 120, "RINGING");
    const group = { label: "Ringing", filter: { workingStatus: "RINGING", search: P }, mode: "ROUND_ROBIN", salespersonIds: ALL.map((k) => u[k]) };
    const pv = await plan([group]);
    assert.equal(pv.status, 200, JSON.stringify(pv.json));
    assert.deepEqual(pv.json.data.groups[0].distribution.map((d: any) => d.count), [40, 40, 40]);
    assert.equal(pv.json.data.applied, false);
    assert.deepEqual(await owners(ids), { none: 120 }, "the preview wrote nothing");
    const done = await plan([{ ...group, expectedTotal: 120 }], true);
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.data.assignedCount, 120);
    assert.deepEqual(await owners(ids), { [u.arun!]: 40, [u.chetan!]: 40, [u.yash!]: 40 });
    assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: ids }, isCurrent: true } }), 120);
    const arunLead = await prisma.lead.findFirst({ where: { id: { in: ids }, ownerId: u.arun }, select: { groupId: true, assignedManagerId: true, workingStatus: true } });
    assert.deepEqual([arunLead!.groupId, arunLead!.assignedManagerId, arunLead!.workingStatus], [u.group_g1, u.m1, "RINGING"], "owner's group, the group's manager; the status is kept");
    const yashLead = await prisma.lead.findFirst({ where: { id: { in: ids }, ownerId: u.yash }, select: { groupId: true, assignedManagerId: true } });
    assert.deepEqual([yashLead!.groupId, yashLead!.assignedManagerId], [u.group_g2, u.m2]);
  });

  it("100 Catalog Sent leads over 3 telecallers = 34/33/33 (a pool filtered by the new status)", async () => {
    const ids = await pool("cat", 100, "CATALOG_SENT");
    const r = await plan([{ filter: { workingStatus: "CATALOG_SENT", search: P }, mode: "ROUND_ROBIN", salespersonIds: ALL.map((k) => u[k]) }], true);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.data.groups[0].distribution.map((d: any) => d.count), [34, 33, 33]);
    assert.deepEqual(await owners(ids), { [u.arun!]: 34, [u.chetan!]: 33, [u.yash!]: 33 });
  });

  it("manual 60/40/20 over 120 leads; counts that do not add up are refused and nothing is written", async () => {
    const ids = await pool("man", 120, "INTERESTED");
    const mk = (counts: number[]) => ({ filter: { workingStatus: "INTERESTED", search: P }, mode: "MANUAL", salespersonIds: ALL.map((k) => u[k]), counts: ALL.map((k, i) => ({ salespersonId: u[k], count: counts[i] })) });
    const bad = await plan([mk([60, 40, 10])], true);
    assert.equal(bad.status, 400);
    assert.match(bad.json.message, /add up to 110, but 120/);
    assert.deepEqual(await owners(ids), { none: 120 });
    const ok = await plan([mk([60, 40, 20])], true);
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual(await owners(ids), { [u.arun!]: 60, [u.chetan!]: 40, [u.yash!]: 20 });
  });

  it("several categories at once, each with its own telecallers and mode, in one request", async () => {
    const a = await pool("g1", 10, "BUSY");
    const b = await pool("g2", 10, "DND");
    const r = await plan([
      { label: "Busy", filter: { workingStatus: "BUSY", search: P }, mode: "ROUND_ROBIN", salespersonIds: [u.arun, u.chetan] },
      { label: "DND", filter: { workingStatus: "DND", search: P }, mode: "MANUAL", salespersonIds: [u.arun, u.yash], counts: [{ salespersonId: u.arun, count: 3 }, { salespersonId: u.yash, count: 7 }] },
    ], true);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(await owners(a), { [u.arun!]: 5, [u.chetan!]: 5 });
    assert.deepEqual(await owners(b), { [u.arun!]: 3, [u.yash!]: 7 });
    const types = await prisma.leadAssignment.findMany({ where: { leadId: { in: [...a, ...b] } }, select: { leadId: true, assignmentType: true } });
    assert.ok(types.filter((t) => (a as string[]).includes(t.leadId)).every((t) => t.assignmentType === "ROUND_ROBIN"));
    assert.ok(types.filter((t) => (b as string[]).includes(t.leadId)).every((t) => t.assignmentType === "MANUAL"));
  });

  it("individually ticked leads; reassigning moves owner and group, closes the old history row, records REASSIGNMENT and keeps the status", async () => {
    const ids = await pool("tick", 6, "FOLLOW_UP");
    const first = await plan([{ leadIds: ids, mode: "ROUND_ROBIN", salespersonIds: [u.arun] }], true);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const second = await plan([{ leadIds: ids.slice(0, 4), mode: "ROUND_ROBIN", salespersonIds: [u.yash, u.chetan] }], true);
    assert.equal(second.json.data.assignedCount, 4);
    const rows = await prisma.lead.findMany({ where: { id: { in: ids } }, select: { id: true, ownerId: true, groupId: true, workingStatus: true } });
    assert.equal(rows.filter((r) => r.ownerId === u.arun).length, 2, "the two not ticked stay with Arun");
    assert.ok(rows.every((r) => r.workingStatus === "FOLLOW_UP"));
    const moved = rows.find((r) => r.ownerId === u.yash)!;
    assert.equal(moved.groupId, u.group_g2);
    const hist = await prisma.leadAssignment.findMany({ where: { leadId: moved.id }, orderBy: { assignedAt: "asc" } });
    assert.deepEqual(hist.map((h) => [h.userId, h.isCurrent, h.assignmentType]), [[u.arun, false, "ROUND_ROBIN"], [u.yash, true, "REASSIGNMENT"]]);
    assert.ok(hist[0]!.unassignedAt);
    assert.equal(await prisma.activity.count({ where: { leadId: moved.id, type: "REASSIGNMENT" } }), 1);
    const same = await plan([{ leadIds: ids.slice(4), mode: "ROUND_ROBIN", salespersonIds: [u.arun] }], true);
    assert.equal(same.json.data.unchangedCount, 2, "already with Arun: no duplicate row");
  });

  it("the pool changed after the preview: nothing is saved (409)", async () => {
    const ids = await pool("chg", 5, "SWITCHED_OFF");
    const g = { filter: { workingStatus: "SWITCHED_OFF", search: P }, mode: "ROUND_ROBIN", salespersonIds: [u.arun] };
    await prisma.lead.create({ data: { leadNumber: `${P}-late`, firstName: P, lastName: "late", workingStatus: "SWITCHED_OFF" } });
    const r = await plan([{ ...g, expectedTotal: 5 }], true);
    assert.equal(r.status, 409);
    assert.deepEqual(await owners(ids), { none: 5 });
  });

  it("a failure in the middle of the save rolls EVERYTHING back (a DB trigger rejects one history row)", async () => {
    const ids = await pool("rb", 30, "NOT_REACHABLE");
    await plan([{ leadIds: ids, mode: "ROUND_ROBIN", salespersonIds: [u.arun] }], true);
    const victim = ids[29]!;
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ta_fail_fn() RETURNS trigger AS $$ BEGIN IF NEW.lead_id = '${victim}'::uuid THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ta_fail BEFORE INSERT ON lead_assignments FOR EACH ROW EXECUTE FUNCTION ta_fail_fn()`);
    try {
      const r = await plan([{ leadIds: ids, mode: "ROUND_ROBIN", salespersonIds: [u.chetan, u.yash] }], true);
      assert.ok(r.status >= 400, "the request failed");
    } finally {
      await prisma.$executeRaw`DROP TRIGGER IF EXISTS ta_fail ON lead_assignments`;
    }
    assert.deepEqual(await owners(ids), { [u.arun!]: 30 }, "no lead moved");
    assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: ids }, isCurrent: true, userId: u.arun } }), 30, "no history row was closed");
    assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: ids }, userId: { in: [u.chetan!, u.yash!] } } }), 0);
    assert.equal(await prisma.activity.count({ where: { leadId: { in: ids }, type: "REASSIGNMENT" } }), 0);
  });

  it("11,680 leads: the save becomes a background job, progress is polled, 5,840 each, and repeating it assigns nothing twice", async () => {
    const ids = await pool("big", 11_680, "CONVERTED");
    const start = await plan([{ label: "Converted", filter: { workingStatus: "CONVERTED", search: P }, mode: "ROUND_ROBIN", salespersonIds: [u.arun, u.chetan], expectedTotal: 11_680 }], true);
    assert.equal(start.status, 202, JSON.stringify(start.json));
    const jobId = start.json.data.job.id;
    let job: any;
    for (let i = 0; i < 600; i++) { job = (await api("admin", "GET", `/lead/leads/bulk/assign-plan/${jobId}`)).json.data; if (job.status !== "RUNNING") break; await new Promise((r) => setTimeout(r, 250)); }
    assert.equal(job.status, "DONE", JSON.stringify(job));
    assert.deepEqual([job.processed, job.assignedCount, job.unchangedCount], [11_680, 11_680, 0]);
    assert.deepEqual(await owners(ids), { [u.arun!]: 5840, [u.chetan!]: 5840 });
    assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: ids }, isCurrent: true } }), 11_680);
    assert.equal((await api("chetan", "GET", `/lead/leads/bulk/assign-plan/${jobId}`)).status, 403, "telecallers cannot read it");
    assert.equal((await api("hr", "GET", `/lead/leads/bulk/assign-plan/${jobId}`)).status, 403);
    const again = await plan([{ label: "Converted", filter: { workingStatus: "CONVERTED", search: P }, mode: "ROUND_ROBIN", salespersonIds: [u.arun, u.chetan] }], true);
    let j2: any = again.json.data.job;
    for (let i = 0; i < 600 && j2.status === "RUNNING"; i++) { await new Promise((r) => setTimeout(r, 250)); j2 = (await api("admin", "GET", `/lead/leads/bulk/assign-plan/${j2.id}`)).json.data; }
    assert.deepEqual([j2.status, j2.assignedCount, j2.unchangedCount], ["DONE", 0, 11_680], "a repeat changes nothing");
    assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: ids } } }), 11_680, "no duplicate history rows");
  });

  it("concurrent requests for the same leads queue on the row locks: one winner per lead, one current history row, no deadlock", async () => {
    const ids = await pool("cc", 200, "CALL_BACK");
    const svc = new LeadService();
    const admin = { id: u.admin!, role: Role.ADMIN, username: "x" } as never;
    const forward = ids.map((leadId) => ({ leadId, salespersonId: u.arun! }));
    const backward = [...ids].reverse().map((leadId) => ({ leadId, salespersonId: u.yash! }));
    const mixed = ids.map((leadId, i) => ({ leadId, salespersonId: i % 2 ? u.chetan! : u.yash! }));
    const results = await Promise.allSettled([svc.bulkAssignPlanned(admin, forward, "MANUAL" as never), svc.bulkAssignPlanned(admin, backward, "MANUAL" as never), svc.bulkAssignPlanned(admin, mixed, "ROUND_ROBIN" as never), plan([{ leadIds: ids, mode: "ROUND_ROBIN", salespersonIds: ALL.map((k) => u[k]) }], true)]);
    assert.ok(results.every((r) => r.status === "fulfilled"), JSON.stringify(results.map((r) => (r.status === "rejected" ? String(r.reason) : "ok"))));
    const cur = await prisma.leadAssignment.groupBy({ by: ["leadId"], where: { leadId: { in: ids }, isCurrent: true }, _count: { _all: true } });
    assert.equal(cur.length, 200);
    assert.ok(cur.every((c) => c._count._all === 1), "exactly one current assignment per lead");
    const owned = await prisma.lead.findMany({ where: { id: { in: ids } }, select: { id: true, ownerId: true } });
    const current = await prisma.leadAssignment.findMany({ where: { leadId: { in: ids }, isCurrent: true }, select: { leadId: true, userId: true } });
    const map = new Map(current.map((c) => [c.leadId, c.userId]));
    assert.ok(owned.every((l) => map.get(l.id) === l.ownerId), "the lead's owner always matches its current history row");
  });
});

// ------------------------------------------------------------------------------------------------ access and workflows
describe("Access and existing workflows", () => {
  it("a telecaller sees only their own leads, cannot open another's, cannot assign; HR cannot assign", async () => {
    const ids = await pool("acc", 6, "NEW");
    await plan([{ leadIds: ids.slice(0, 3), mode: "ROUND_ROBIN", salespersonIds: [u.arun] }, { leadIds: ids.slice(3), mode: "ROUND_ROBIN", salespersonIds: [u.chetan] }], true);
    const mine = await api("arun", "GET", `/lead/leads?limit=50&search=${P}`);
    const myIds = mine.json.data.data.map((l: any) => l.id);
    assert.ok(myIds.length >= 3 && myIds.every((id: string) => id === id));
    const ownerOfAll = await prisma.lead.findMany({ where: { id: { in: myIds } }, select: { ownerId: true } });
    assert.ok(ownerOfAll.every((l) => l.ownerId === u.arun), "every lead Arun sees is Arun's");
    assert.ok(ids.slice(3).every((id) => !myIds.includes(id)));
    assert.equal((await api("arun", "GET", `/lead/leads/${ids[3]}`)).status >= 400, true, "another telecaller's lead is not available");
    assert.equal((await api("arun", "POST", "/lead/leads/bulk/assign-plan", { groups: [{ leadIds: ids, mode: "ROUND_ROBIN", salespersonIds: [u.arun] }] })).status, 403);
    assert.equal((await plan([{ leadIds: ids, mode: "ROUND_ROBIN", salespersonIds: [u.arun] }], true, "hr")).status, 403);
    assert.equal((await plan([{ leadIds: ids, mode: "ROUND_ROBIN", salespersonIds: [u.arun] }], true, "chetan")).status, 403);
    assert.equal((await api(null, "POST", "/lead/leads/bulk/assign-plan", { groups: [] })).status, 401);
  });

  it("a Manager assigns only their own leads to their own team", async () => {
    const own = await pool("mg", 10, "RINGING", { assignedManagerId: u.m1 });
    const other = await pool("mo", 4, "RINGING", { assignedManagerId: u.m2 });
    const preview = await plan([{ leadIds: own, mode: "ROUND_ROBIN", salespersonIds: [u.arun, u.chetan] }], false, "m1");
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    assert.deepEqual(preview.json.data.groups[0].distribution.map((d: any) => d.count), [5, 5]);
    assert.equal((await plan([{ leadIds: own, mode: "ROUND_ROBIN", salespersonIds: [u.yash] }], false, "m1")).status >= 400, true, "another team's telecaller is refused, even in the preview");
    assert.equal((await plan([{ leadIds: other, mode: "ROUND_ROBIN", salespersonIds: [u.arun] }], true, "m1")).status, 409, "another manager's leads are not available");
    assert.equal((await plan([{ filter: { workingStatus: "RINGING", search: P }, mode: "ROUND_ROBIN", salespersonIds: [u.arun, u.chetan] }], false, "m1")).json.data.groups[0].total >= 10, true);
    const done = await plan([{ leadIds: own, mode: "ROUND_ROBIN", salespersonIds: [u.arun, u.chetan] }], true, "m1");
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.deepEqual(await owners(other), { none: 4 });
    assert.ok((await prisma.lead.findMany({ where: { id: { in: own } }, select: { assignedManagerId: true } })).every((l) => l.assignedManagerId === u.m1));
  });

  it("an inactive telecaller or a non-telecaller is refused", async () => {
    const ids = await pool("bad", 2, "NEW");
    assert.equal((await plan([{ leadIds: ids, mode: "ROUND_ROBIN", salespersonIds: [u.old] }], true)).status, 400);
    assert.equal((await plan([{ leadIds: ids, mode: "ROUND_ROBIN", salespersonIds: [u.m1] }], true)).status, 400);
    assert.deepEqual(await owners(ids), { none: 2 });
  });

  it("existing workflows: the telecaller updates a lead's status (including Catalog sent), and the list filters by it", async () => {
    const [id] = await pool("wf", 1, "NEW");
    await plan([{ leadIds: [id], mode: "ROUND_ROBIN", salespersonIds: [u.arun] }], true);
    const patch = await api("arun", "PATCH", `/lead/leads/${id}`, { workingStatus: "CATALOG_SENT" });
    assert.equal(patch.status, 200, JSON.stringify(patch.json));
    assert.equal((await prisma.lead.findUnique({ where: { id } }))!.workingStatus, "CATALOG_SENT");
    const filtered = await api("arun", "GET", `/lead/leads?workingStatus=CATALOG_SENT&search=${P}`);
    assert.ok(filtered.json.data.data.some((l: any) => l.id === id));
    assert.ok(filtered.json.data.data.every((l: any) => l.workingStatus === "CATALOG_SENT"));
    const admin = await api("admin", "GET", `/lead/leads?workingStatus=CATALOG_SENT&search=${P}&limit=5`);
    assert.equal(admin.status, 200);
    const back = await api("arun", "PATCH", `/lead/leads/${id}`, { workingStatus: "RINGING" });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    const bulk = await api("admin", "POST", "/lead/leads/bulk/update-status", { leadIds: [id], workingStatus: "CATALOG_SENT" });
    assert.equal(bulk.status, 200, JSON.stringify(bulk.json));
  });
});
