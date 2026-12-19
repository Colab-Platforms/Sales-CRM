// Recruitment (/recruitment) over HTTP through the REAL router, on real tables. ISOLATED database only; removes everything it creates.
// Focus: who may do what, recruiter scoping (a recruiter only ever sees/changes what is assigned to them), import, assignment, export safety.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { signToken } from "../../lib/jwt.js";
import { Role } from "../../../generated/prisma/enums.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import { requestId } from "../../middlewares/requestId.js";
import recruitmentRoutes from "./recruitment.routes.js";

const tag = randomUUID().slice(0, 6);
let server: Server;
let base = "";
const users: Record<string, { id: string }> = {};
const tokens: Record<string, string> = {};
const jobIds: string[] = [];
const ok = (s: number) => s === 200 || s === 201;
// 10-digit mobiles unique to this run (digits taken from the tag's hex via charCode so it is always numeric)
const seed = [...tag].map((c) => c.charCodeAt(0) % 10).join("");
const mobile = (n: number) => `9${seed}${String(n).padStart(3, "0")}`;

async function makeUser(key: string, role: Role) {
  const username = `rc-${tag}-${key}`;
  const u = await prisma.user.create({ data: { name: `RC ${key}`, username, role }, select: { id: true } });
  users[key] = u;
  tokens[key] = signToken({ sub: u.id, role, username } as never);
}
const api = async (who: string | null, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json: any = null;
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString("utf8"); // keeps the BOM (fetch().text() would strip it)
  try { json = JSON.parse(text); } catch { /* csv / empty */ }
  return { status: res.status, json, text, headers: res.headers };
};
const makeJob = async (title: string) => {
  const r = await api("hr", "POST", "/recruitment/jobs", { title: `${title} ${tag}` });
  if (r.json?.data?.id) jobIds.push(r.json.data.id);
  return r.json.data as { id: string };
};
const addApp = async (who: string, jobId: string, n: number, over: Record<string, unknown> = {}) =>
  (await api(who, "POST", "/recruitment/applications", { jobId, name: `Cand ${n}`, mobile: mobile(n), ...over })).json?.data as { id: string; status: string; recruiterId: string | null };
const importCsv = async (jobId: string, csv: string, mapping: object) => {
  const form = new FormData();
  form.append("file", new Blob([csv], { type: "text/csv" }), "apps.csv");
  form.append("columnMapping", JSON.stringify(mapping));
  const res = await fetch(`${base}/recruitment/jobs/${jobId}/applications/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${tokens.hr}` }, body: form });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

before(async () => {
  const rows = await prisma.$queryRaw<{ current_database: string }[]>`select current_database()::text as current_database`;
  if (rows[0]?.current_database !== "crm_iso") throw new Error(`GUARD: only runs on crm_iso (got ${rows[0]?.current_database})`);
  for (const [k, r] of [["admin", Role.ADMIN], ["hr", Role.HR], ["mgr", Role.MANAGER], ["sales", Role.SALESPERSON], ["recA", Role.RECRUITER], ["recB", Role.RECRUITER]] as const) await makeUser(k, r);
  const app = express();
  app.use(requestId);
  app.use(express.json());
  app.use("/recruitment", recruitmentRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await prisma.applicationAssignment.deleteMany({ where: { application: { jobId: { in: jobIds } } } });
  await prisma.application.deleteMany({ where: { jobId: { in: jobIds } } });
  await prisma.applicationImportBatch.deleteMany({ where: { jobId: { in: jobIds } } });
  await prisma.job.deleteMany({ where: { id: { in: jobIds } } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(users).map((u) => u.id) } } });
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.$disconnect();
});

describe("recruitment: who may call", () => {
  it("anonymous 401; Manager and Salesperson 403 everywhere", async () => {
    assert.equal((await api(null, "GET", "/recruitment/jobs")).status, 401);
    for (const who of ["mgr", "sales"]) for (const [m, p] of [["GET", "/recruitment/jobs"], ["GET", "/recruitment/applications"], ["GET", "/recruitment/distribution"], ["POST", "/recruitment/jobs"]] as const) {
      assert.equal((await api(who, m, p, m === "POST" ? { title: "Nope" } : undefined)).status, 403, `${who} ${m} ${p}`);
    }
  });
  it("Recruiter is refused every staff-only route (jobs write/detail, import, assign, distribution, export)", async () => {
    const job = await makeJob("Gate");
    const id = job.id;
    const probes: [string, string, unknown?][] = [
      ["POST", "/recruitment/jobs", { title: "Rec job" }], ["GET", `/recruitment/jobs/${id}`], ["PATCH", `/recruitment/jobs/${id}`, { title: "x" }],
      ["GET", `/recruitment/jobs/${id}/applications`], ["GET", `/recruitment/jobs/${id}/applications/export`], ["POST", "/recruitment/applications/assign", { applicationIds: [randomUUID()], recruiterIds: [randomUUID()] }],
      ["POST", `/recruitment/applications/import/${randomUUID()}/confirm`], ["GET", "/recruitment/distribution"],
    ];
    for (const [m, p, b] of probes) assert.equal((await api("recA", m, p, b)).status, 403, `${m} ${p}`);
  });
});

describe("recruitment: jobs", () => {
  it("HR creates and updates a job; validation rejects short title / bad status / empty patch", async () => {
    const job = await makeJob("Create");
    assert.ok(job.id);
    assert.equal((await api("hr", "POST", "/recruitment/jobs", { title: "x" })).status, 400);
    assert.equal((await api("hr", "PATCH", `/recruitment/jobs/${job.id}`, {})).status, 400);
    assert.equal((await api("hr", "PATCH", `/recruitment/jobs/${job.id}`, { status: "BOGUS" })).status, 400);
    assert.equal((await api("hr", "PATCH", `/recruitment/jobs/${job.id}`, { status: "CLOSED" })).json.data.status, "CLOSED");
    assert.equal((await api("hr", "PATCH", `/recruitment/jobs/${randomUUID()}`, { title: "ghost" })).status, 404);
    assert.equal((await api("hr", "GET", "/recruitment/jobs/not-a-uuid")).status, 400);
  });
});

describe("recruitment: applications and recruiter scoping", () => {
  it("HR adds an unassigned (NEW) application; a recruiter adds one straight into their own queue (ASSIGNED)", async () => {
    const job = await makeJob("Add");
    const byHr = await addApp("hr", job.id, 1);
    assert.equal(byHr.status, "NEW");
    assert.equal(byHr.recruiterId, null);
    const byRec = await addApp("recA", job.id, 2);
    assert.equal(byRec.status, "ASSIGNED");
    assert.equal(byRec.recruiterId, users.recA!.id);
    const assignments = await prisma.applicationAssignment.count({ where: { applicationId: byRec.id, recruiterId: users.recA!.id, isCurrent: true } });
    assert.equal(assignments, 1);
  });

  it("the same mobile twice for one job is refused (409), including a differently formatted copy; another job accepts it", async () => {
    const job = await makeJob("Dupe");
    const job2 = await makeJob("Dupe2");
    await addApp("hr", job.id, 10);
    assert.equal((await api("hr", "POST", "/recruitment/applications", { jobId: job.id, name: "Again", mobile: mobile(10) })).status, 409);
    assert.equal((await api("hr", "POST", "/recruitment/applications", { jobId: job.id, name: "Spaced", mobile: ` ${mobile(10)} ` })).status, 409);
    assert.equal((await api("hr", "POST", "/recruitment/applications", { jobId: job.id, name: "With +91", mobile: `+91${mobile(10).slice(-10)}` })).status, 409);
    assert.equal(ok((await api("hr", "POST", "/recruitment/applications", { jobId: job2.id, name: "Other job", mobile: mobile(10) })).status), true);
  });

  it("create validation: short name, short mobile, junk mobile, bad job id, unknown job", async () => {
    const job = await makeJob("Val");
    for (const over of [{ name: "A" }, { mobile: "123" }, { jobId: "nope" }]) assert.equal((await api("hr", "POST", "/recruitment/applications", { jobId: job.id, name: "Valid Name", mobile: mobile(20), ...over })).status, 400, JSON.stringify(over));
    assert.equal((await api("hr", "POST", "/recruitment/applications", { jobId: job.id, name: "Valid Name", mobile: "abcdefghij" })).status, 400);
    assert.equal((await api("hr", "POST", "/recruitment/applications", { jobId: randomUUID(), name: "Valid Name", mobile: mobile(21) })).status, 404);
  });

  it("a recruiter sees only their own applications, whatever filters they send; another's id looks missing (404)", async () => {
    const job = await makeJob("Scope");
    const a = await addApp("recA", job.id, 30);
    const b = await addApp("recB", job.id, 31);
    const unassigned = await addApp("hr", job.id, 32);
    const idsFor = async (who: string, q = "") => (await api(who, "GET", `/recruitment/applications?pageSize=100&jobId=${job.id}${q}`)).json.data.items.map((x: { id: string }) => x.id);
    assert.deepEqual(await idsFor("recA"), [a.id]);
    assert.deepEqual(await idsFor("recA", `&recruiterId=${users.recB!.id}`), [a.id], "recruiterId filter must not widen a recruiter's scope");
    assert.deepEqual(await idsFor("recA", "&recruiterId=unassigned"), [a.id]);
    assert.equal((await api("recA", "GET", `/recruitment/applications/${b.id}`)).status, 404);
    assert.equal((await api("recA", "GET", `/recruitment/applications/${unassigned.id}`)).status, 404);
    assert.equal((await api("recA", "PATCH", `/recruitment/applications/${b.id}`, { status: "HIRED" })).status, 404);
    assert.equal((await prisma.application.findUniqueOrThrow({ where: { id: b.id } })).status, "ASSIGNED");
    const hrAll = await idsFor("hr");
    assert.ok([a.id, b.id, unassigned.id].every((id) => hrAll.includes(id)), "HR sees all");
    assert.deepEqual(await idsFor("hr", "&recruiterId=unassigned"), [unassigned.id]);
  });

  it("recruiter may record only the screening outcome (SCREENED/SHORTLISTED/HIRED/REJECTED) and notes; other statuses and empty patch are 400", async () => {
    const job = await makeJob("Status");
    const a = await addApp("recA", job.id, 40);
    for (const status of ["NEW", "ASSIGNED", "RINGING", "BOGUS"]) assert.equal((await api("recA", "PATCH", `/recruitment/applications/${a.id}`, { status })).status, 400, status);
    assert.equal((await api("recA", "PATCH", `/recruitment/applications/${a.id}`, {})).status, 400);
    const r = await api("recA", "PATCH", `/recruitment/applications/${a.id}`, { status: "SHORTLISTED", notes: "Good fit" });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.status, "SHORTLISTED");
    assert.equal(r.json.data.notes, "Good fit");
    assert.equal((await api("recA", "PATCH", `/recruitment/applications/${a.id}`, { notes: "x".repeat(5001) })).status, 400);
  });

  it("list validation: pageSize > 100, page 0, bad status, bad recruiterId", async () => {
    for (const q of ["pageSize=101", "page=0", "status=BOGUS", "recruiterId=nope"]) assert.equal((await api("hr", "GET", `/recruitment/applications?${q}`)).status, 400, q);
  });

  it("search matches name/email/mobile case-insensitively and pages do not overlap", async () => {
    const job = await makeJob("Search");
    await addApp("hr", job.id, 50, { name: `Zed Unique${tag}` });
    await addApp("hr", job.id, 51, { name: "Other Person", email: `Mixed.Case${tag}@Example.com` });
    const q = async (s: string) => (await api("hr", "GET", `/recruitment/applications?jobId=${job.id}&q=${encodeURIComponent(s)}`)).json.data.total;
    assert.equal(await q(`zed unique${tag}`), 1);
    assert.equal(await q(`mixed.case${tag}@example.com`), 1);
    assert.equal(await q(mobile(50)), 1);
    for (let i = 52; i < 55; i++) await addApp("hr", job.id, i);
    const p1 = (await api("hr", "GET", `/recruitment/applications?jobId=${job.id}&pageSize=3&page=1`)).json.data.items.map((x: { id: string }) => x.id);
    const p2 = (await api("hr", "GET", `/recruitment/applications?jobId=${job.id}&pageSize=3&page=2`)).json.data.items.map((x: { id: string }) => x.id);
    assert.equal(p1.length, 3);
    assert.ok(p2.length >= 1 && !p2.some((id: string) => p1.includes(id)));
  });

  // Not asserted as a failure on purpose: whether a CLOSED job should refuse new applications is a product decision. Today it accepts them (todo = reported, does not fail the suite).
  it("a CLOSED job refuses new applications", { todo: "currently accepted - product decision" }, async () => {
    const job = await makeJob("Closed");
    await api("hr", "PATCH", `/recruitment/jobs/${job.id}`, { status: "CLOSED" });
    const r = await api("hr", "POST", "/recruitment/applications", { jobId: job.id, name: "Late Applicant", mobile: mobile(60) });
    assert.ok(r.status >= 400, `got ${r.status}`);
  });
});

describe("recruitment: assignment", () => {
  it("one recruiter = manual assign; NEW becomes ASSIGNED, a worked status is kept; assignment history keeps exactly one current row", async () => {
    const job = await makeJob("Assign");
    const fresh = await addApp("hr", job.id, 70);
    const worked = await addApp("recA", job.id, 71);
    await api("recA", "PATCH", `/recruitment/applications/${worked.id}`, { status: "SHORTLISTED" });
    const r = await api("hr", "POST", "/recruitment/applications/assign", { applicationIds: [fresh.id, worked.id], recruiterIds: [users.recB!.id] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data, { assignedCount: 2, unchangedCount: 0 });
    const f = await prisma.application.findUniqueOrThrow({ where: { id: fresh.id } });
    const w = await prisma.application.findUniqueOrThrow({ where: { id: worked.id } });
    assert.equal(f.status, "ASSIGNED");
    assert.equal(f.recruiterId, users.recB!.id);
    assert.equal(w.status, "SHORTLISTED");
    assert.equal(w.recruiterId, users.recB!.id);
    assert.equal(await prisma.applicationAssignment.count({ where: { applicationId: worked.id, isCurrent: true } }), 1, "exactly one current assignment");
    assert.equal(await prisma.applicationAssignment.count({ where: { applicationId: worked.id } }), 2, "history kept");
    // the original owner lost access
    assert.equal((await api("recA", "GET", `/recruitment/applications/${worked.id}`)).status, 404);
  });

  it("several recruiters = even split; re-assigning to the same recruiter is a no-op", async () => {
    const job = await makeJob("Split");
    const apps = [];
    for (let i = 80; i < 86; i++) apps.push(await addApp("hr", job.id, i));
    const body = { applicationIds: apps.map((a) => a.id), recruiterIds: [users.recA!.id, users.recB!.id] };
    assert.deepEqual((await api("hr", "POST", "/recruitment/applications/assign", body)).json.data, { assignedCount: 6, unchangedCount: 0 });
    const perRec = await prisma.application.groupBy({ by: ["recruiterId"], where: { jobId: job.id }, _count: { _all: true } });
    assert.deepEqual(perRec.map((p) => p._count._all).sort(), [3, 3]);
    assert.deepEqual((await api("hr", "POST", "/recruitment/applications/assign", body)).json.data, { assignedCount: 0, unchangedCount: 6 });
  });

  it("refuses: non-recruiter or unknown user as recruiter (400), unknown application (404), empty/oversize lists (400)", async () => {
    const job = await makeJob("AssignBad");
    const a = await addApp("hr", job.id, 90);
    const assign = (body: unknown) => api("hr", "POST", "/recruitment/applications/assign", body);
    assert.equal((await assign({ applicationIds: [a.id], recruiterIds: [users.sales!.id] })).status, 400);
    assert.equal((await assign({ applicationIds: [a.id], recruiterIds: [randomUUID()] })).status, 400);
    assert.equal((await assign({ applicationIds: [randomUUID()], recruiterIds: [users.recA!.id] })).status, 404);
    assert.equal((await assign({ applicationIds: [], recruiterIds: [users.recA!.id] })).status, 400);
    assert.equal((await assign({ applicationIds: [a.id], recruiterIds: [] })).status, 400);
    assert.equal((await assign({ applicationIds: ["nope"], recruiterIds: [users.recA!.id] })).status, 400);
    assert.equal((await prisma.application.findUniqueOrThrow({ where: { id: a.id } })).recruiterId, null, "a refused assign changes nothing");
  });

  it("an inactive recruiter cannot be assigned work", async () => {
    const job = await makeJob("Inactive");
    const a = await addApp("hr", job.id, 95);
    await prisma.user.update({ where: { id: users.recB!.id }, data: { status: "INACTIVE" as never } });
    try {
      assert.equal((await api("hr", "POST", "/recruitment/applications/assign", { applicationIds: [a.id], recruiterIds: [users.recB!.id] })).status, 400);
    } finally {
      await prisma.user.update({ where: { id: users.recB!.id }, data: { status: "ACTIVE" as never } });
    }
  });

  it("distribution counts unassigned and per-recruiter totals for the job", async () => {
    const job = await makeJob("Dist");
    await addApp("hr", job.id, 100);
    await addApp("recA", job.id, 101);
    const d = (await api("hr", "GET", `/recruitment/distribution?jobId=${job.id}`)).json.data;
    assert.equal(d.unassigned, 1);
    const mine = d.recruiters.find((r: { id: string }) => r.id === users.recA!.id);
    assert.equal(mine.total, 1);
    assert.equal(mine.pending, 1);
  });
});

describe("recruitment: CSV import", () => {
  it("preview flags missing name / bad mobile / in-file and existing duplicates; confirm imports only valid rows, once", async () => {
    const job = await makeJob("Import");
    await addApp("hr", job.id, 110); // already exists
    const csv = ["Full Name,Phone,Mail,City", `Good One,${mobile(111)},good@x.com,Pune`, `,${mobile(112)},,`, "No Mobile,,,", `Dup In File,${mobile(111)},,`, `Existing,${mobile(110)},,`, "Bad Mobile,abc,,"].join("\n");
    const prev = await importCsv(job.id, csv, { "Full Name": "name", Phone: "mobile", Mail: "email" });
    assert.equal(prev.status, 200, JSON.stringify(prev.json));
    assert.equal(prev.json.data.totalRows, 6);
    assert.equal(prev.json.data.validRows, 1);
    assert.equal(prev.json.data.duplicateRows, 2);
    assert.equal(prev.json.data.invalidRows, 3);
    const batchId = prev.json.data.batchId;
    assert.equal((await api("recA", "POST", `/recruitment/applications/import/${batchId}/confirm`)).status, 403);
    const done = await api("hr", "POST", `/recruitment/applications/import/${batchId}/confirm`);
    assert.equal(done.status, 201);
    assert.deepEqual({ imported: done.json.data.importedCount, skipped: done.json.data.skippedCount }, { imported: 1, skipped: 0 });
    assert.equal((await api("hr", "POST", `/recruitment/applications/import/${batchId}/confirm`)).status, 409, "a batch confirms once");
    const imported = await prisma.application.findFirstOrThrow({ where: { jobId: job.id, name: "Good One" } });
    assert.deepEqual(imported.extra, { City: "Pune" }, "unmapped columns are kept as extra");
  });

  it("refuses: no file, bad mapping JSON, mapping without name/mobile, non-CSV, empty CSV, unknown batch", async () => {
    const job = await makeJob("ImportBad");
    const post = async (form: FormData) => (await fetch(`${base}/recruitment/jobs/${job.id}/applications/import/preview`, { method: "POST", headers: { Authorization: `Bearer ${tokens.hr}` }, body: form })).status;
    assert.equal(await post(new FormData()), 400, "no file");
    const f1 = new FormData(); f1.append("file", new Blob(["a,b\n1,2"], { type: "text/csv" }), "a.csv"); f1.append("columnMapping", "{not json");
    assert.equal(await post(f1), 400, "bad json");
    assert.equal((await importCsv(job.id, "a,b\n1,2", { a: "name" })).status, 400, "mapping lacks mobile");
    assert.equal((await importCsv(job.id, "a,b\n", { a: "name", b: "mobile" })).status, 400, "no rows");
    const f2 = new FormData(); f2.append("file", new Blob(["a,b\n1,2"], { type: "application/pdf" }), "a.pdf"); f2.append("columnMapping", JSON.stringify({ a: "name", b: "mobile" }));
    assert.notEqual(await post(f2), 200, "non-CSV");
    assert.equal((await api("hr", "POST", `/recruitment/applications/import/${randomUUID()}/confirm`)).status, 404);
  });
});

describe("recruitment: export", () => {
  it("is HR/Admin only, neutralises spreadsheet formulas, quotes commas, and includes unmapped columns", async () => {
    const job = await makeJob("Export");
    await addApp("hr", job.id, 120, { name: "=HYPERLINK(\"http://evil\")", notes: "line1,with comma" });
    await addApp("hr", job.id, 121, { name: "+SUM(1)", email: "-x@y.com" });
    const res = await api("hr", "GET", `/recruitment/jobs/${job.id}/applications/export`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /csv/);
    assert.ok(res.text.startsWith("﻿"), "UTF-8 BOM for Excel");
    const dataLines = res.text.split("\r\n").slice(1).filter(Boolean);
    assert.equal(dataLines.length, 2);
    for (const line of dataLines) assert.ok(!/(^|,)"?[=+\-@]/.test(line), `formula not neutralised: ${line}`);
    assert.ok(res.text.includes('"line1,with comma"'));
    assert.equal((await api("admin", "GET", `/recruitment/jobs/${job.id}/applications/export`)).status, 200);
    assert.equal((await api("mgr", "GET", `/recruitment/jobs/${job.id}/applications/export`)).status, 403);
  });
});

describe("recruitment: recruiter job list", () => {
  it("a recruiter may list jobs (needed to add an application)", async () => {
    assert.equal((await api("recA", "GET", "/recruitment/jobs")).status, 200);
  });
  // Observation, not a pass/fail rule: the job list carries company-wide application totals, so a recruiter sees counts for applications that are not theirs.
  it("job list counts are not company-wide for a recruiter", { todo: "currently company-wide totals" }, async () => {
    const job = await makeJob("Counts");
    await addApp("hr", job.id, 130);
    await addApp("recB", job.id, 131);
    const row = (await api("recA", "GET", "/recruitment/jobs")).json.data.find((j: { id: string }) => j.id === job.id);
    assert.equal(row.totalApplications, 0, `recruiter A owns none here but sees total=${row.totalApplications}`);
  });
});
