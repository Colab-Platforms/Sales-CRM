import { normalizeMobile } from "@/lib/leadIdentity.js";
import { sha256Hex } from "../../integrations/integrations.common.js";
import { cleanPhone, normalizeHeader, readCustomer } from "../import/import.columns.js";
import { statusFromTag } from "../import/import.tagging.js";
import type { LeadWorkingStatus } from "../../../../generated/prisma/enums.js";

export type SheetCell = {
  formattedValue?: string;
  effectiveValue?: { numberValue?: number; errorValue?: unknown };
  hyperlink?: string;
};
export type SheetRow = { values?: SheetCell[] };
export class LplError extends Error {}

const columns = ["Timestamp", "Name", "Shop Name", "Mobile", "WhatsApp", "Shop Kind", "State", "City", "Monthly Order Amount", "Status", "Photo Link", "Phone Link", "GST Number", "Question"] as const;
type Column = (typeof columns)[number];

// Keep the original disposition as well. A note about sending a catalogue, for example,
// does not tell us whether the customer is interested.
export function lplStatus(text: string): LeadWorkingStatus | null {
  switch (normalizeHeader(text)) {
    case "notanswering":
    case "notanswrering":
    case "ringingonly": return "RINGING";
    case "busyrightnow":
    case "busyrihgtnow": return "BUSY";
    case "callbackaftersometime": return "CALL_BACK";
    case "notinterestedcallcut": return "NOT_INTERESTED";
    case "swithoff": return "SWITCHED_OFF";
    case "notreceiveincomingcall": return "NOT_REACHABLE";
    // Spellings that appear in the live sheet.
    case "catlogsend":
    case "catlogsent":
    case "cataloguesend":
    case "catalogsended": return "CATALOG_SENT";
    default: return statusFromTag(text);
  }
}

function headerIndex(row: SheetRow) {
  const names = (row.values ?? []).map(cell => normalizeHeader(cell.formattedValue ?? ""));
  const index = new Map<Column, number>();
  for (const column of columns) {
    const name = normalizeHeader(column);
    const position = names.indexOf(name);
    if (position < 0 && ["Status", "Photo Link", "Phone Link"].includes(column)) continue;
    if (position < 0 || position !== names.lastIndexOf(name)) {
      throw new LplError("Check the LPL header row. Expected exactly one " + column + " column.");
    }
    index.set(column, position);
  }
  if (!index.has("Status") && !index.has("Phone Link") && !index.has("Photo Link")) {
    throw new LplError("Check the LPL header row. The Status column is missing.");
  }
  return index;
}

function phoneValue(cell?: SheetCell) {
  // Display formatting may round long numbers to scientific notation.
  return cleanPhone(String(cell?.effectiveValue?.numberValue ?? cell?.formattedValue ?? "").replace(/^p:/i, ""));
}

function parseRow(row: SheetRow, index: Map<Column, number>, spreadsheetId: string, rowNumber: number) {
  const cell = (column: Column) => row.values?.[index.get(column)!];
  const value = (column: Column) => cell(column)?.formattedValue?.trim() ?? "";
  const timestamp = value("Timestamp");
  if (!timestamp || cell("Timestamp")?.effectiveValue?.errorValue) return { error: "Missing or invalid timestamp" };
  const whatsapp = phoneValue(cell("WhatsApp"));
  const mobile = phoneValue(cell("Mobile"));
  const contact = normalizeMobile(mobile) ? mobile : whatsapp;
  const customer = readCustomer({
    name: value("Name") || value("Shop Name"),
    mobile: contact,
    city: value("City"),
    state: value("State"),
    question: value("Question"),
  }, { name: "fullName", mobile: "mobile", city: "city", state: "state", question: "requirement" });
  if (!customer.normalizedMobile) return { error: "Check Mobile and WhatsApp" };
  // Use the underlying date serial when present. Changing display formats or sorting rows must not create new leads.
  const submitted = cell("Timestamp")?.effectiveValue?.numberValue ?? timestamp;
  const key = sha256Hex(JSON.stringify([spreadsheetId, "LPL", submitted]));
  const legacyKey = sha256Hex(JSON.stringify([spreadsheetId, "LPL", submitted, customer.normalizedMobile]));
  const legacyColumn = index.has("Phone Link") ? "Phone Link" : "Photo Link";
  const disposition = index.has("Status") ? value("Status") : value(legacyColumn);
  const link = cell("Photo Link")?.hyperlink || value("Photo Link") || cell("Phone Link")?.hyperlink || value("Phone Link");
  const isLink = (text: string) => /^https?:\/\//i.test(text);
  const status = isLink(disposition) || (!index.has("Status") && isLink(link)) ? "" : disposition;
  const details = {
    timestamp,
    name: value("Name"),
    shopName: value("Shop Name"),
    mobile,
    whatsapp,
    shopKind: value("Shop Kind"),
    state: value("State"),
    city: value("City"),
    monthlyOrderAmount: value("Monthly Order Amount"),
    status,
    photoLink: isLink(link) ? link : (cell("Status")?.hyperlink || (isLink(disposition) ? disposition : "")),
    gstNumber: value("GST Number"),
    question: value("Question"),
  };
  return {
    key,
    legacyKey,
    rowNumber,
    lead: {
      firstName: customer.firstName,
      lastName: customer.lastName,
      mobile: customer.normalizedMobile,
      normalizedMobile: customer.normalizedMobile,
      location: customer.location,
      requirement: customer.requirement,
      workingStatus: lplStatus(status) ?? "NEW" as const,
      importData: { lplKey: key, lpl: details },
    },
  };
}

export type Submission = Extract<ReturnType<typeof parseRow>, { key: string }>;

export function parseLplRows(rows: SheetRow[], spreadsheetId: string) {
  const index = headerIndex(rows[0] ?? {});
  const submissions = new Map<string, Submission>();
  const ambiguous = new Set<string>();
  const issues: { row: number; reason: string }[] = [];
  let duplicates = 0;
  for (const [i, row] of rows.entries()) {
    if (i === 0 || !row.values?.some(cell => cell.formattedValue?.trim())) continue;
    const result = parseRow(row, index, spreadsheetId, i + 1);
    if (result.error !== undefined) {
      issues.push({ row: i + 1, reason: result.error });
      continue;
    }
    const prior = submissions.get(result.key);
    if (ambiguous.has(result.key) || (prior && prior.legacyKey !== result.legacyKey)) {
      const reason = "Different contacts share a timestamp. Give each submission a unique timestamp.";
      if (prior) issues.push({ row: prior.rowNumber, reason });
      issues.push({ row: i + 1, reason });
      submissions.delete(result.key);
      ambiguous.add(result.key);
    } else if (prior) duplicates++;
    else submissions.set(result.key, result);
  }
  return { submissions: [...submissions.values()], issues, duplicates };
}
