// The file-format half of the lead download: what one cell looks like in a CSV and in an Excel sheet. No database.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parse } from "csv-parse/sync";
import { csvLine, exportColumns, xlsxCell } from "./lead.export.js";
import { validateExportLeadsQuerySchema } from "./lead.validators.js";

describe("CSV cells", () => {
  it("commas, quotes and line breaks survive a round trip through a CSV reader", () => {
    const cells = ["Asha, Patel", 'said "call me"', "line one\nline two", 42, null];
    assert.deepEqual(parse(csvLine(cells)), [["Asha, Patel", 'said "call me"', "line one\nline two", "42", ""]]);
  });
  it("text a spreadsheet would run as a formula is defused", () => {
    for (const evil of ["=HYPERLINK(\"http://x\")", "@SUM(A1)", "-1+cmd|' /C calc'!A0", "+1+cmd|' /C calc'!A0", "\t=1+1"]) {
      assert.equal(parse(csvLine([evil]))[0][0], `'${evil}`, evil);
    }
  });
  it("a phone number keeps its + sign and gets no apostrophe, so it can be dialled or imported again", () => {
    assert.equal(csvLine(["+919876543210"]), "+919876543210\r\n");
    assert.equal(csvLine(["+91 98765 43210"]), "+91 98765 43210\r\n");
  });
});

describe("Excel cells", () => {
  it("text stays exactly as typed: an Excel text cell is never run as a formula", () => {
    assert.equal(xlsxCell("- wants 2 boxes"), "- wants 2 boxes");
    assert.equal(xlsxCell(1250.5), 1250.5);
  });
  it("characters Excel cannot store, and text longer than one cell can hold, do not corrupt the file", () => {
    assert.equal(xlsxCell("a\u0000b\u000bc"), "a b c");
    const long = xlsxCell("x".repeat(40_000)) as string;
    assert.ok(long.length <= 32_767);
    assert.match(long, /cut: too long for one Excel cell/);
  });
});

describe("columns", () => {
  const headers = (role: "ADMIN" | "MANAGER" | "SALESPERSON") => exportColumns(role).map((c) => c.header);
  it("a salesperson's file has no Manager column, like their Leads table; an admin's and a manager's do", () => {
    assert.ok(headers("ADMIN").includes("Manager"));
    assert.ok(headers("MANAGER").includes("Manager"));
    assert.ok(!headers("SALESPERSON").includes("Manager"));
  });
  it("location, follow-ups and notes are there; nothing about call recordings or transcripts is", () => {
    for (const h of ["Location", "Next follow-up (IST)", "Follow-up note", "Notes"]) assert.ok(headers("SALESPERSON").includes(h), h);
    assert.ok(!headers("ADMIN").some((h) => /record|transcript/i.test(h)));
  });
});

describe("the download request", () => {
  it("needs a known format", () => {
    assert.ok(validateExportLeadsQuerySchema({}).error);
    assert.ok(validateExportLeadsQuerySchema({ format: "pdf" }).error);
    assert.ok(!validateExportLeadsQuerySchema({ format: "xlsx" }).error);
    assert.ok(!validateExportLeadsQuerySchema({ format: "csv" }).error);
  });
  it("refuses a filter it does not know instead of ignoring it, which would download more leads than the screen shows", () => {
    assert.ok(validateExportLeadsQuerySchema({ format: "csv", workingStatuss: "NEW" }).error);
  });
});
