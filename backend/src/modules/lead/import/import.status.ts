import { LeadWorkingStatus } from "../../../../generated/prisma/enums.js";
import { normalizeHeader } from "./import.columns.js";
import { statusAliasEntries, statusFromTag, taggingColumn } from "./import.tagging.js";

// LEAD STATUS AND TELECALLER FROM A CUSTOMER FILE'S "Status" AND "Assignment" COLUMNS (the distributor's lead sheet).
//  - Like Tagging, both columns are found by their header name and never through the editable column mapping; the text also stays on the lead as ordinary file data.
//  - A file WITH a Tagging column keeps the older, lenient Tagging behaviour (import.tagging.ts) untouched.
//  - The Status column is strict: a blank value is a new lead, a recognised value (capitals, spaces and small spelling slips tolerated) sets that status, and anything else - for example a Google
//    Drive link - is reported as a problem on that row instead of being imported silently.
//  - The Assignment column names a telecaller. Blank = unassigned; a name that is not exactly one active telecaller the importer may assign to is only a WARNING: the lead is imported unassigned, with its own status.
// Pure functions: no database, no file access.

const STATUS_HEADERS = new Set(["status", "leadstatus"]);
const ASSIGNMENT_HEADERS = new Set(["assignment", "assignedto", "assignedtelecaller", "telecaller", "assignedtelecallers"]);

export const statusHeader = (headers: readonly string[]): string | null => headers.find((h) => STATUS_HEADERS.has(normalizeHeader(h))) ?? null;
export const assignmentHeader = (headers: readonly string[]): string | null => headers.find((h) => ASSIGNMENT_HEADERS.has(normalizeHeader(h))) ?? null;

/** Headers the importer reads by name, so the column screen never asks the user to choose a field for them. */
export const isSpecialHeader = (header: string): boolean => {
  const key = normalizeHeader(header);
  return key === "tagging" || STATUS_HEADERS.has(key) || ASSIGNMENT_HEADERS.has(key);
};

const squash = (v: string): string => v.toLowerCase().replace(/[\s._\-/]/g, "");

function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/** The status of one Status cell: exact spelling first, then ONE-letter slips of a long word ("ringng", "catlog sent"). A value two different statuses could be mistaken for is not guessed. */
export function statusFromStatusCell(raw: string): LeadWorkingStatus | null {
  const exact = statusFromTag(raw);
  if (exact) return exact;
  const key = squash(raw);
  if (key.length < 6) return null;
  const found = new Set<LeadWorkingStatus>();
  for (const [alias, status] of statusAliasEntries()) if (alias.length >= 6 && Math.abs(alias.length - key.length) <= 1 && distance(alias, key) <= 1) found.add(status);
  return found.size === 1 ? [...found][0]! : null;
}

export type StatusCell = { kind: "blank" } | { kind: "ok"; status: LeadWorkingStatus } | { kind: "invalid"; value: string };

export function parseStatusCell(raw: string | null | undefined): StatusCell {
  const value = (raw ?? "").trim();
  if (!value) return { kind: "blank" };
  if (/^(https?:\/\/|www\.)/i.test(value)) return { kind: "invalid", value: value.slice(0, 100) };
  const status = statusFromStatusCell(value);
  return status ? { kind: "ok", status } : { kind: "invalid", value: value.slice(0, 100) };
}

// ------------------------------------------------------------------------------------------------ telecallers

export type TelecallerRef = { id: string; name: string; username: string; groupId: string | null; teamManagerId: string | null };

export type TelecallerIndex = { byKey: Map<string, TelecallerRef[]>; count: number };

const personKey = (v: string): string => v.toLowerCase().replace(/\s+/g, " ").trim();

/** Looks a telecaller up by full name or username, or - when it is unambiguous - by first name ("Arun" for "Arun Kumar"). */
export function buildTelecallerIndex(users: readonly TelecallerRef[]): TelecallerIndex {
  const byKey = new Map<string, TelecallerRef[]>();
  const add = (key: string, u: TelecallerRef) => {
    if (!key) return;
    const list = byKey.get(key) ?? [];
    if (!list.some((x) => x.id === u.id)) list.push(u);
    byKey.set(key, list);
  };
  for (const u of users) {
    add(personKey(u.name), u);
    add(personKey(u.username), u);
    add(personKey(u.name).split(" ")[0] ?? "", u);
  }
  return { byKey, count: users.length };
}

const NO_ASSIGNEE = new Set(["", "unassigned", "none", "na", "n/a", "-", "--", "nil", "not assigned"]);

export type AssigneeCell = { kind: "none" } | { kind: "ok"; user: TelecallerRef } | { kind: "invalid"; value: string; reason: string };

export function resolveAssignee(raw: string | null | undefined, index: TelecallerIndex): AssigneeCell {
  const value = (raw ?? "").trim();
  if (NO_ASSIGNEE.has(personKey(value))) return { kind: "none" };
  const shown = value.slice(0, 100);
  if (/^(https?:\/\/|www\.)/i.test(value)) return { kind: "invalid", value: shown, reason: `Assignment "${shown}" is not a telecaller` };
  const hits = index.byKey.get(personKey(value)) ?? [];
  if (hits.length === 1) return { kind: "ok", user: hits[0]! };
  if (hits.length > 1) return { kind: "invalid", value: shown, reason: `Assignment "${shown}" matches more than one telecaller; use the full name` };
  return { kind: "invalid", value: shown, reason: `Assignment "${shown}" is not an active telecaller you can assign to` };
}

// ------------------------------------------------------------------------------------------------ one row

export type RowExtras = {
  status: LeadWorkingStatus | null;
  assignee: TelecallerRef | null;
  /** Why the row cannot be imported (an unrecognised status); null = fine. An unknown telecaller is only a warning: see assigneeValue. */
  problem: string | null;
  statusValue: { kind: "blank" | "ok" | "invalid" | "tagging"; value: string } | null;
  assigneeValue: { kind: "none" | "ok" | "invalid"; value: string } | null;
};

/** What the Status / Tagging and Assignment columns say about one staged row (keyed by header; blank cells are absent). */
export function readRowExtras(cells: Record<string, string>, telecallers: TelecallerIndex): RowExtras {
  const keys = Object.keys(cells);
  const out: RowExtras = { status: null, assignee: null, problem: null, statusValue: null, assigneeValue: null };

  const tag = taggingColumn(keys);
  const statusCol = tag ? null : statusHeader(keys);
  if (tag) {
    out.status = statusFromTag(cells[tag] ?? "");
    out.statusValue = { kind: "tagging", value: cells[tag] ?? "" };
  } else if (statusCol) {
    const cell = parseStatusCell(cells[statusCol]);
    out.statusValue = { kind: cell.kind, value: cell.kind === "ok" ? cell.status : cell.kind === "invalid" ? cell.value : "" };
    if (cell.kind === "ok") out.status = cell.status;
    else if (cell.kind === "invalid") out.problem = `Status "${cell.value}" is not a lead status`;
  } else {
    out.statusValue = { kind: "blank", value: "" };
  }

  const assignCol = assignmentHeader(keys);
  if (assignCol) {
    const cell = resolveAssignee(cells[assignCol], telecallers);
    out.assigneeValue = { kind: cell.kind, value: cell.kind === "ok" ? cell.user.name : cell.kind === "invalid" ? cell.value : "" };
    if (cell.kind === "ok") out.assignee = cell.user;
    // an unknown / inactive / ambiguous telecaller never rejects the row: the lead is imported UNASSIGNED with its own status, and the preview warns (assigneeValue.kind = "invalid")
  } else {
    out.assigneeValue = { kind: "none", value: "" };
  }
  return out;
}
