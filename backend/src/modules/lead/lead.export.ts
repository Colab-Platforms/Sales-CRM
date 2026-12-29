import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import ExcelJS from "exceljs";
import type { Response } from "express";
import { CallDirection, CallStatus, Role, TaskStatus, type LeadWorkingStatus, type TaskType } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { statusForRole } from "@/lib/leadStatusView.js";
import { classifyCallStatus } from "../abandonment/abandonment.filters.js";
import { AI_AGENT_INCLUDE, aiAgentTag } from "../agency/agency.tag.js";
import { FOLLOW_UP_TASK_TYPES } from "../tasks/tasks.followup.js";

// THE LEADS DOWNLOAD (Excel / CSV): which columns it has, how a lead becomes a row, and how the file is written. Which leads are in it is LeadService.exportBatches, the list's own filter code.
// Call activity is included; nothing from a call RECORDING is (no link, availability, transcript or summary), so none of that is even read here.

export const LEAD_EXPORT_SELECT = {
  id: true,
  leadNumber: true,
  firstName: true,
  lastName: true,
  mobile: true,
  email: true,
  requirement: true,
  location: true,
  importData: true,
  workingStatus: true,
  priority: true,
  customerClass: true,
  orderCount: true,
  totalOrdersValue: true,
  lastOrderAt: true,
  createdAt: true,
  lastContactedAt: true,
  source: { select: { name: true } },
  owner: { select: { name: true } },
  assignedManager: { select: { name: true } },
  group: { select: { name: true } },
  interestedProduct: { select: { name: true } },
  segments: { select: { segment: { select: { name: true } } }, orderBy: { addedAt: "asc" } },
  tasks: {
    where: { type: { in: [...FOLLOW_UP_TASK_TYPES] } },
    select: { type: true, status: true, description: true, scheduledAt: true, createdAt: true, createdBy: { select: { name: true } } },
  },
  calls: { select: { direction: true, status: true, startedAt: true, createdAt: true, notes: true, outcome: { select: { name: true } }, agent: { select: { name: true } } } },
  // A recovery note logged with a call repeats that call's note.
  recoveryActions: { where: { callId: null, notes: { not: null } }, select: { notes: true, createdAt: true, performedBy: { select: { name: true } } } },
  orders: { select: { orderNumber: true, status: true, totalAmount: true }, orderBy: { createdAt: "desc" } },
  ...AI_AGENT_INCLUDE,
} satisfies Prisma.LeadSelect;

export type ExportLead = Prisma.LeadGetPayload<{ select: typeof LEAD_EXPORT_SELECT }> & { whatsappInterested: boolean };
export type Cell = string | number | null;
export type ExportFormat = "xlsx" | "csv";

const SEPARATOR = " | ";
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** "NOT_REACHABLE" -> "Not reachable", as the Leads page writes it. */
const label = (code: string) => (code === "DND" || code === "VIP" ? code : code.charAt(0) + code.slice(1).toLowerCase().replaceAll("_", " "));
const followUpLabel = (type: TaskType) => (type === "CALLBACK" ? "Call back" : "Follow up");
/** India time as "2026-11-05 14:17": reads the same everywhere and sorts correctly as text. */
const ist = (d: Date | null | undefined) => (d ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 16).replace("T", " ") : null);

const callTime = (call: ExportLead["calls"][number]) => call.startedAt ?? call.createdAt;
const lastCall = (lead: ExportLead) => lead.calls.reduce<ExportLead["calls"][number] | null>((last, call) => (last && callTime(last) >= callTime(call) ? last : call), null);
const nextFollowUp = (lead: ExportLead) => lead.tasks.filter((t) => t.status === TaskStatus.PENDING).sort((a, b) => Number(a.scheduledAt) - Number(b.scheduledAt))[0];

/** Everything people wrote about the lead, newest first: call notes, follow-up notes, recovery notes. */
function notes(lead: ExportLead): string {
  const entries = [
    // A call that never went out carries the provider's error text there, unless somebody logged a result on it.
    ...lead.calls.filter((c) => c.outcome || c.status !== CallStatus.FAILED).map((c) => ({ at: callTime(c), by: c.agent.name, about: c.outcome?.name ?? "Call", text: c.notes })),
    ...lead.recoveryActions.map((r) => ({ at: r.createdAt, by: r.performedBy?.name, about: "Recovery", text: r.notes })),
    // Last, so that a note copied from a call onto its reminder is dropped here and kept on the call.
    ...lead.tasks.map((t) => ({ at: t.createdAt, by: t.createdBy?.name, about: followUpLabel(t.type), text: t.description })),
  ];
  const seen = new Set<string>();
  return entries
    .map((e) => ({ ...e, text: oneLine(e.text ?? "") }))
    .filter((e) => e.text && !seen.has(e.text) && seen.add(e.text))
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .map((e) => `${[ist(e.at), e.by, e.about].filter(Boolean).join(", ")}: ${e.text}`)
    .join(SEPARATOR);
}

type ImportData = { fields?: Record<string, string>; extra?: Record<string, string>; lpl?: Record<string, string> };
const imported = (lead: ExportLead): ImportData => (lead.importData && typeof lead.importData === "object" ? (lead.importData as ImportData) : {});
const address = (key: "address" | "city" | "state" | "pincode") => (lead: ExportLead) => imported(lead).fields?.[key] || imported(lead).lpl?.[key] || null;

/** What the lead's file or sheet carried that has no column of its own. Ids the importer keeps for itself are not listed. */
function importedDetails(lead: ExportLead): string {
  const { fields = {}, lpl = {}, extra = {} } = imported(lead);
  const details: [string, unknown][] = [
    ["Product", fields.product],
    ["Payment", fields.paymentInfo],
    ["Shop name", lpl.shopName],
    ["Shop kind", lpl.shopKind],
    ["WhatsApp", lpl.whatsapp],
    ["Monthly order amount", lpl.monthlyOrderAmount],
    ["GST number", lpl.gstNumber],
    ["Photo", lpl.photoLink],
    ["Sheet status", lpl.status],
    ...Object.entries(extra),
  ];
  return details.map(([name, value]) => [name, oneLine(String(value ?? ""))]).filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`).join(SEPARATOR);
}

interface Column {
  header: string;
  width: number;
  value: (lead: ExportLead, role: Role) => Cell;
}

const COLUMNS: Column[] = [
  { header: "Lead number", width: 24, value: (l) => l.leadNumber },
  { header: "Name", width: 24, value: (l) => [l.firstName, l.lastName].filter(Boolean).join(" ") },
  { header: "Phone", width: 16, value: (l) => l.mobile },
  { header: "Email", width: 28, value: (l) => l.email },
  { header: "Location", width: 24, value: (l) => l.location },
  { header: "Address", width: 34, value: address("address") },
  { header: "City", width: 16, value: address("city") },
  { header: "State", width: 16, value: address("state") },
  { header: "Pincode", width: 10, value: address("pincode") },
  { header: "Source", width: 18, value: (l) => l.source?.name ?? null },
  { header: "Status", width: 16, value: (l, role) => label(statusForRole(l.workingStatus as LeadWorkingStatus, role)) },
  { header: "Priority", width: 10, value: (l) => label(l.priority) },
  { header: "Campaign segments", width: 26, value: (l) => l.segments.map((s) => s.segment.name).join(", ") },
  { header: "Customer type", width: 14, value: (l) => (l.customerClass ? label(l.customerClass) : null) },
  { header: "Manager", width: 20, value: (l) => l.assignedManager?.name ?? null },
  { header: "Salesperson", width: 20, value: (l) => l.owner?.name ?? null },
  { header: "Team", width: 18, value: (l) => l.group?.name ?? null },
  { header: "Requirement", width: 36, value: (l) => l.requirement },
  { header: "Interested product", width: 24, value: (l) => l.interestedProduct?.name ?? null },
  { header: "Created (IST)", width: 18, value: (l) => ist(l.createdAt) },
  { header: "Last contacted (IST)", width: 20, value: (l) => ist(l.lastContactedAt) },
  { header: "Next follow-up (IST)", width: 20, value: (l) => ist(nextFollowUp(l)?.scheduledAt) },
  { header: "Follow-up type", width: 14, value: (l) => { const next = nextFollowUp(l); return next ? followUpLabel(next.type) : null; } },
  { header: "Follow-up note", width: 34, value: (l) => nextFollowUp(l)?.description ?? null },
  { header: "Follow-ups completed", width: 20, value: (l) => l.tasks.filter((t) => t.status === TaskStatus.COMPLETED).length },
  { header: "Call attempts", width: 14, value: (l) => l.calls.filter((c) => c.direction === CallDirection.OUTBOUND).length },
  { header: "Answered calls", width: 15, value: (l) => l.calls.filter((c) => c.direction === CallDirection.OUTBOUND && classifyCallStatus(c.status) === "successful").length },
  { header: "Last call (IST)", width: 18, value: (l) => { const call = lastCall(l); return call ? ist(callTime(call)) : null; } },
  { header: "Last call result", width: 20, value: (l) => { const call = lastCall(l); return call ? (call.outcome?.name ?? label(call.status)) : null; } },
  { header: "Past orders", width: 12, value: (l) => l.orderCount },
  { header: "Past order value", width: 16, value: (l) => (l.totalOrdersValue === null ? null : Number(l.totalOrdersValue)) },
  { header: "Last order (IST)", width: 18, value: (l) => ist(l.lastOrderAt) },
  { header: "CRM orders", width: 34, value: (l) => l.orders.map((o) => `${o.orderNumber} (${label(o.status)}, ${Number(o.totalAmount)})`).join(SEPARATOR) },
  { header: "AI Agent", width: 26, value: (l) => { const tag = aiAgentTag(l.activities, l._count.activities); return tag && (tag.lastTitle ?? tag.lastResult ?? "Yes"); } },
  { header: "WhatsApp interested", width: 20, value: (l) => (l.whatsappInterested ? "Yes" : "No") },
  { header: "Notes", width: 60, value: notes },
  { header: "Other imported details", width: 40, value: importedDetails },
];

/** A salesperson's Leads table has no Manager column, and neither does their file. */
export const exportColumns = (role: Role): Column[] => (role === Role.SALESPERSON ? COLUMNS.filter((c) => c.header !== "Manager") : COLUMNS);

const PHONE = /^\+\d[\d ]*$/;

/** One CSV line. Text a spreadsheet would run as a formula gets an apostrophe in front; a phone number is only digits after its +, so it is left alone. */
export function csvLine(cells: Cell[]): string {
  const cell = (v: Cell) => {
    if (v === null) return "";
    if (typeof v === "number") return String(v);
    const text = /^[=+\-@\t\r]/.test(v) && !PHONE.test(v) ? `'${v}` : v;
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return cells.map(cell).join(",") + "\r\n";
}

const EXCEL_CELL_LIMIT = 32_767;
const CUT = " … (cut: too long for one Excel cell)";

/** One Excel cell. Control characters and over-long text make Excel call the whole file damaged. */
export function xlsxCell(v: Cell): Cell {
  if (typeof v !== "string") return v;
  const text = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, " ");
  return text.length > EXCEL_CELL_LIMIT ? text.slice(0, EXCEL_CELL_LIMIT - CUT.length) + CUT : text;
}

async function* csvText(headers: string[], batches: AsyncIterable<Cell[][]>): AsyncGenerator<string> {
  yield "\ufeff" + csvLine(headers); // the mark makes Excel read names in Hindi and other scripts correctly
  for await (const rows of batches) yield rows.map(csvLine).join("");
}

/** Resolves once the reader has caught up (or gone away), so a slow connection does not pile the file up in memory. */
const roomIn = (out: PassThrough) =>
  new Promise<void>((resolve) => {
    if (!out.writableNeedDrain || out.destroyed) return resolve();
    const done = () => { out.off("drain", done); out.off("close", done); resolve(); };
    out.on("drain", done);
    out.on("close", done);
  });

async function writeXlsx(out: PassThrough, columns: Column[], batches: AsyncIterable<Cell[][]>): Promise<void> {
  const book = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: true, useSharedStrings: false });
  const sheet = book.addWorksheet("Leads", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = columns.map((c) => ({ header: c.header, width: c.width }));
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  const heading = sheet.getRow(1);
  heading.font = { bold: true };
  heading.commit();
  for await (const rows of batches) {
    for (const row of rows) sheet.addRow(row.map(xlsxCell)).commit();
    await roomIn(out);
    if (out.destroyed) return;
  }
  sheet.commit();
  // Not awaited: it only settles when `out` finishes, which the caller waits for - and never would after a cancelled download.
  book.commit().catch((error: Error) => out.destroy(error));
}

const CONTENT_TYPE: Record<ExportFormat, string> = { csv: "text/csv; charset=utf-8", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };

/** Writes the file to the response as the leads are read, and returns how many there were. Rejects if reading fails or the download is cancelled. */
export async function sendLeadExport(res: Response, format: ExportFormat, role: Role, batches: AsyncGenerator<ExportLead[]>): Promise<number> {
  const columns = exportColumns(role);
  const first = await batches.next();
  let count = 0;
  async function* rows(): AsyncGenerator<Cell[][]> {
    try {
      for (let batch = first; !batch.done; batch = await batches.next()) {
        count += batch.value.length;
        yield batch.value.map((lead) => columns.map((c) => c.value(lead, role)));
      }
    } finally {
      await batches.return(undefined);
    }
  }

  res.setHeader("Content-Type", CONTENT_TYPE[format]);
  res.setHeader("Content-Disposition", `attachment; filename="leads-${ist(new Date())!.slice(0, 10)}.${format}"`);
  res.setHeader("Cache-Control", "no-store");
  if (format === "csv") {
    await pipeline(csvText(columns.map((c) => c.header), rows()), res);
    return count;
  }
  const out = new PassThrough();
  await Promise.all([writeXlsx(out, columns, rows()).catch((error: Error) => { out.destroy(error); throw error; }), pipeline(out, res)]);
  return count;
}
