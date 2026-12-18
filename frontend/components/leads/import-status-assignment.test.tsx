// Frontend tests for the Status / Assignment part of the lead import preview.
// Run with: ../backend/node_modules/.bin/tsx --test components/leads/import-status-assignment.test.tsx
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { PreviewSummary } from "./import-leads-dialog";
import type { FileImportPreview } from "@/lib/api-client/types/lead.types";

const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
const base: FileImportPreview = { totalRows: 300, eligibleRows: 290, invalidRows: 10, newLeads: 290, missingPhone: 0, missingOrderCount: 290, invalidOrderCount: 0, classification: { repeat: 0, loyal: 0, vip: 0, unclassified: 290 }, problems: [] };
const sheet: FileImportPreview = {
  ...base,
  statusColumn: { column: "Status", strict: true, counts: [{ status: "NEW", count: 150 }, { status: "RINGING", count: 90 }, { status: "CATALOG_SENT", count: 50 }], invalidRows: 6, invalidValues: [{ value: "https://drive.google.com/x", count: 6 }] },
  assignmentColumn: { column: "Assignment", counts: [{ name: "Arun", count: 100 }, { name: "Chetan", count: 80 }], unassigned: 110, invalidRows: 4, invalidValues: [{ value: "Zed", count: 4 }] },
  duplicates: { existingInCrm: 12, repeatedInFile: 3 },
};

describe("Status and Assignment in the import preview", () => {
  it("shows leads per status, per telecaller and without a telecaller", () => {
    const t = text(renderToStaticMarkup(<PreviewSummary preview={sheet} segment={null} />));
    for (const part of ["Lead status from the Status column", "New: 150", "Ringing: 90", "Catalog sent: 50", "Arun: 100", "Chetan: 80", "Without a telecaller: 110"]) assert.ok(t.includes(part), part);
  });
  it("flags invalid statuses and unknown telecallers, as rows that will not be imported", () => {
    const t = text(renderToStaticMarkup(<PreviewSummary preview={sheet} segment={null} />));
    assert.match(t, /6 row\(s\) have a status that is not a lead status and will NOT be imported: "https:\/\/drive\.google\.com\/x" \(6\)/);
    assert.match(t, /Warning: 4 row\(s\) name someone who is not an active telecaller .* WILL be imported, unassigned, with their own status: "Zed" \(4\)/);
  });
  it("shows duplicates as information only", () => {
    const t = text(renderToStaticMarkup(<PreviewSummary preview={sheet} segment={null} />));
    assert.match(t, /12 number\(s\) already in the CRM, 3 repeated inside the file/);
  });
  it("shows nothing extra for a file without those columns, or an older server reply", () => {
    for (const p of [base, { ...base, statusColumn: { column: null, strict: false, counts: [], invalidRows: 0, invalidValues: [] }, assignmentColumn: { column: null, counts: [], unassigned: 0, invalidRows: 0, invalidValues: [] }, duplicates: { existingInCrm: 0, repeatedInFile: 0 } }]) {
      assert.ok(!renderToStaticMarkup(<PreviewSummary preview={p} segment={null} />).includes("import-status-assignment"));
    }
  });
});
