// Demo lead import (Admin and Manager): the real upload dialog works end to end on the session's own data. The uploaded .xlsx / .csv is read in memory, mapped, previewed and
// turned into DEMO leads; nothing is stored anywhere else. The "uploaded file" is whatever the person picks, so rows are treated as untrusted text.
import ExcelJS from "exceljs";
import type { Request, Router } from "express";
import { demoId, type DemoLead, type DemoWorld } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import { sendCsv } from "./demo.export.js";

type Field = "fullName" | "firstName" | "lastName" | "mobile" | "email" | "city" | "state" | "address" | "requirement" | "location" | "sourceName" | "extra";
interface Batch { id: string; fileName: string; headers: string[]; rows: string[][]; mapping: Record<string, Field>; segmentId: string | null; finished: { created: number; duplicates: number; failed: number; at: number; problems: { row: number; reason: string }[] } | null; userId: string }

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 5000;
// Per session: demo user ids are identical in every session, so a shared map would leak imports between visitors.
const batchesByWorld = new WeakMap<object, Map<string, Batch>>();
const batchesOf = (world: object): Map<string, Batch> => {
  let m = batchesByWorld.get(world);
  if (!m) batchesByWorld.set(world, (m = new Map()));
  return m;
};
const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
const GUESS: [Field, string[]][] = [["fullName", ["name", "fullname", "customername", "customer"]], ["firstName", ["firstname", "first"]], ["lastName", ["lastname", "surname"]], ["mobile", ["mobile", "phone", "phonenumber", "mobilenumber", "contact", "whatsapp"]], ["email", ["email", "emailid", "mail"]], ["city", ["city", "town"]], ["state", ["state", "province"]], ["address", ["address"]], ["requirement", ["requirement", "need", "interest", "product"]], ["sourceName", ["source", "leadsource"]]];
const guess = (header: string): { field: Field; confidence: "exact" | "likely" | "none" } => {
  const n = norm(header);
  for (const [field, names] of GUESS) if (names.includes(n)) return { field, confidence: "exact" };
  for (const [field, names] of GUESS) if (names.some((x) => n.includes(x) && x.length > 3)) return { field, confidence: "likely" };
  return { field: "extra", confidence: "none" };
};
const phone = (raw: string): string | null => {
  const d = raw.replace(/[^\d+]/g, "");
  return /^\+?\d{10,15}$/.test(d) ? (d.startsWith("+") ? d : d.length === 10 ? `+91${d}` : `+${d}`) : null;
};

function csvRows(textIn: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < textIn.length; i++) {
    const ch = textIn[i]!;
    if (quoted) { if (ch === '"') { if (textIn[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch; }
    else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && textIn[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

/** Pulls the first uploaded file out of a multipart body (no network, no temp file). */
function multipartFile(body: Buffer, contentType: string): { name: string; data: Buffer } | null {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!boundary) return null;
  const marker = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  let at = body.indexOf(marker);
  while (at >= 0) {
    const next = body.indexOf(marker, at + marker.length);
    if (next < 0) break;
    const part = body.subarray(at + marker.length, next);
    const split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, split).toString("utf8");
    const file = /filename="([^"]*)"/.exec(head);
    if (split >= 0 && file) return { name: file[1] ?? "upload", data: part.subarray(split + 4, part.length - 2) };
    at = next;
  }
  return null;
}

async function readTable(file: { name: string; data: Buffer }): Promise<{ headers: string[]; rows: string[][] } | string> {
  const lower = file.name.toLowerCase();
  let all: string[][];
  if (lower.endsWith(".csv")) all = csvRows(file.data.toString("utf8").replace(/^﻿/, ""));
  else if (lower.endsWith(".xlsx")) {
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(file.data as unknown as ArrayBuffer); } catch { return "That file could not be read as an Excel workbook."; }
    const sheet = wb.worksheets[0];
    if (!sheet) return "The workbook has no sheets.";
    all = [];
    sheet.eachRow({ includeEmpty: false }, (row) => all.push((row.values as unknown[]).slice(1).map((x) => (x === null || x === undefined ? "" : typeof x === "object" && "text" in (x as object) ? String((x as { text: unknown }).text) : String(x)))));
  } else return "Upload an .xlsx or .csv file.";
  if (all.length < 2) return "The file needs a header row and at least one data row.";
  if (all.length - 1 > MAX_ROWS) return `The demo imports at most ${MAX_ROWS} rows.`;
  const headers = all[0]!.map((h, i) => h.trim() || `Column ${i + 1}`);
  return { headers, rows: all.slice(1) };
}

function evaluate(world: DemoWorld, b: Batch) {
  const col = (f: Field) => b.headers.findIndex((h) => b.mapping[h] === f);
  const get = (row: string[], f: Field) => (col(f) >= 0 ? (row[col(f)] ?? "").trim() : "");
  const existing = new Set(world.leads.map((l) => l.mobile));
  const seen = new Set<string>();
  const problems: { row: number; reason: string }[] = [];
  const ok: { row: string[]; mobile: string }[] = [];
  let duplicates = 0, missingPhone = 0;
  b.rows.forEach((row, i) => {
    const mobile = phone(get(row, "mobile"));
    if (!mobile) { missingPhone++; problems.push({ row: i + 2, reason: get(row, "mobile") ? "Invalid phone number" : "Missing phone number" }); return; }
    if (existing.has(mobile) || seen.has(mobile)) { duplicates++; problems.push({ row: i + 2, reason: "Duplicate phone number" }); return; }
    if (!get(row, "fullName") && !get(row, "firstName")) { problems.push({ row: i + 2, reason: "Missing name" }); return; }
    seen.add(mobile);
    ok.push({ row, mobile });
  });
  return { ok, problems, duplicates, missingPhone, get };
}
const previewOf = (world: DemoWorld, b: Batch) => {
  const e = evaluate(world, b);
  return { totalRows: b.rows.length, eligibleRows: e.ok.length, invalidRows: b.rows.length - e.ok.length - e.duplicates, newLeads: e.ok.length, missingPhone: e.missingPhone, missingOrderCount: e.ok.length, invalidOrderCount: 0, classification: { repeat: 0, loyal: 0, vip: 0, unclassified: e.ok.length }, problems: e.problems.slice(0, 20), tagging: null };
};

export function registerImport(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const gate = roles("ADMIN", "MANAGER");
  const mine = (req: Request) => { const b = batchesOf(w(req)).get(String(req.params.batchId)); return b && b.userId === v(req).user.id ? b : undefined; };

  router.post("/lead/leads/import/file", gate, (req, res) => {
    const chunks: Buffer[] = [];
    let size = 0, dead = false;
    req.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_BYTES) { dead = true; fail(res, 413, "The demo accepts files up to 5 MB."); req.destroy(); } else chunks.push(chunk); });
    req.on("end", async () => {
      if (dead) return;
      const file = multipartFile(Buffer.concat(chunks), String(req.headers["content-type"] ?? ""));
      if (!file) return void fail(res, 400, "Choose a file to upload.");
      const table = await readTable(file);
      if (typeof table === "string") return void fail(res, 400, table);
      const mapping: Record<string, Field> = {};
      const columns = table.headers.map((header, i) => { const g = guess(header); mapping[header] = g.field; return { header, field: g.field, confidence: g.confidence, samples: table.rows.slice(0, 3).map((r) => r[i] ?? "").filter(Boolean) }; });
      const world = w(req);
      const batches = batchesOf(world);
      if (batches.size > 20) batches.delete(batches.keys().next().value as string);
      const batch: Batch = { id: demoId(31, ++world.extra.counter), fileName: file.name.slice(0, 120), headers: table.headers, rows: table.rows, mapping, segmentId: null, finished: null, userId: v(req).user.id };
      batches.set(batch.id, batch);
      ok(res, { batchId: batch.id, fileName: batch.fileName, totalRows: table.rows.length, segmentId: null, rememberedMapping: false, columns, mapping, needsReview: columns.filter((x) => x.confidence === "likely").map((x) => ({ header: x.header })), unrecognized: columns.filter((x) => x.confidence === "none").map((x) => x.header), preview: previewOf(world, batch) });
    });
    req.on("error", () => void fail(res, 400, "The upload was interrupted."));
  });
  router.patch("/lead/leads/import/:batchId/mapping", gate, (req, res) => {
    const b = mine(req);
    if (!b) return void fail(res, 404, "Import not found");
    const incoming = ((req.body ?? {}) as { mapping?: Record<string, string> }).mapping ?? {};
    const allowed: Field[] = ["fullName", "firstName", "lastName", "mobile", "email", "city", "state", "address", "requirement", "location", "sourceName", "extra"];
    for (const [h, f] of Object.entries(incoming)) { if (!b.headers.includes(h) || !allowed.includes(f as Field)) return void fail(res, 400, "Invalid column mapping."); b.mapping[h] = f as Field; }
    ok(res, { batchId: b.id, mapping: b.mapping, preview: previewOf(w(req), b) });
  });
  router.post("/lead/leads/import/:batchId/start", gate, (req, res) => {
    const b = mine(req);
    if (!b) return void fail(res, 404, "Import not found");
    const world = w(req);
    const me = v(req);
    if (b.finished) return void ok(res, progress(b));
    const e = evaluate(world, b);
    const source = (name: string) => world.sources.find((s) => s.name.toLowerCase() === name.toLowerCase()) ?? world.sources[0]!;
    const segment = world.extra.segments.find((s) => s.id === (req.body as { segmentId?: string } | undefined)?.segmentId);
    let n = world.leads.length;
    for (const { row, mobile } of e.ok) {
      const full = e.get(row, "fullName");
      const first = e.get(row, "firstName") || full.split(/\s+/)[0] || "Imported";
      const last = e.get(row, "lastName") || full.split(/\s+/).slice(1).join(" ");
      const now = Date.now();
      const lead: DemoLead = { id: demoId(4, 2000 + ++world.extra.counter), leadNumber: `DEMO-L-${String(++n).padStart(4, "0")}`, firstName: first.slice(0, 80), lastName: last.slice(0, 80), mobile, email: e.get(row, "email").slice(0, 120) || `demo.import${n}@example.com`, location: [e.get(row, "city"), e.get(row, "state")].filter(Boolean).join(", ").slice(0, 100), requirement: e.get(row, "requirement").slice(0, 300), sourceId: source(e.get(row, "sourceName")).id, workingStatus: "NEW", priority: "MEDIUM", ownerId: null, managerId: me.role === "MANAGER" ? me.user.id : null, createdAt: now, updatedAt: now };
      world.leads.unshift(lead);
      world.notes.push({ id: demoId(6, ++world.extra.counter), leadId: lead.id, actorId: me.user.id, at: now, title: `Imported from ${b.fileName}`, description: null, type: "LEAD_CREATED" });
      segment?.leadIds.push(lead.id);
    }
    b.segmentId = segment?.id ?? null;
    b.finished = { created: e.ok.length, duplicates: e.duplicates, failed: b.rows.length - e.ok.length - e.duplicates, at: Date.now(), problems: e.problems };
    ok(res, progress(b), "Import finished (demo)");
  });
  const progress = (b: Batch) => ({ batchId: b.id, fileName: b.fileName, status: b.finished ? "COMMITTED" : "DRAFT", segmentId: b.segmentId, totalRows: b.rows.length, processedRows: b.finished ? b.rows.length : 0, pendingRows: b.finished ? 0 : b.rows.length, percent: b.finished ? 100 : 0, created: b.finished?.created ?? 0, updated: 0, segmentMembershipsAdded: b.segmentId ? (b.finished?.created ?? 0) : 0, duplicates: b.finished?.duplicates ?? 0, failed: b.finished?.failed ?? 0, startedAt: b.finished ? new Date(b.finished.at).toISOString() : null, finishedAt: b.finished ? new Date(b.finished.at).toISOString() : null, error: null, canResume: false, tagging: null });
  router.get("/lead/leads/import/:batchId/progress", gate, (req, res) => {
    const b = mine(req);
    return b ? ok(res, progress(b)) : fail(res, 404, "Import not found");
  });
  router.get("/lead/leads/import/:batchId/report", gate, (req, res) => {
    const b = mine(req);
    if (!b?.finished) return void fail(res, 404, "No report for this import yet.");
    sendCsv(res, `import-report-${b.id.slice(-6)}.csv`, ["Row", "Reason"], b.finished.problems.map((p) => [p.row, p.reason]));
  });
}
