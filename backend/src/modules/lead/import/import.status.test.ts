import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LeadWorkingStatus } from "../../../../generated/prisma/enums.js";
import { detectColumns } from "./import.columns.js";
import { assignmentHeader, buildTelecallerIndex, isSpecialHeader, parseStatusCell, readRowExtras, resolveAssignee, statusHeader, type TelecallerRef } from "./import.status.js";

const SHEET_HEADER = ["Timestamp", "Name", "Shop Name", "Mobile", "WhatsApp", "Shop Kind", "State", "City", "Status", "Assignment"];
const tc = (id: string, name: string, username = name.toLowerCase()): TelecallerRef => ({ id, name, username, groupId: null, teamManagerId: null });
const team = buildTelecallerIndex([tc("a", "Arun"), tc("c", "Chetan"), tc("y", "Yash"), tc("r1", "Ravi Kumar"), tc("r2", "Ravi Shah")]);

describe("Status column", () => {
  it("is found by its header, with the trailing space and capitals a spreadsheet leaves", () => {
    assert.equal(statusHeader(SHEET_HEADER), "Status");
    assert.equal(statusHeader(["Name", " STATUS "]), " STATUS ");
    assert.equal(assignmentHeader(SHEET_HEADER), "Assignment");
    assert.ok(isSpecialHeader("Status") && isSpecialHeader("Assignment ") && !isSpecialHeader("Shop Kind"));
  });
  it("maps New, Ringing and Catalog Sent, and turns Unassigned into New", () => {
    for (const [raw, status] of [["New", "NEW"], ["Ringing", "RINGING"], ["Catalog Sent", "CATALOG_SENT"], ["catalog-sent", "CATALOG_SENT"], ["CATALOGUE SENT", "CATALOG_SENT"], ["Unassigned", "NEW"], ["  unassigned ", "NEW"], ["Not Interested", "NOT_INTERESTED"], ["Call Back", "CALL_BACK"]] as const) {
      assert.deepEqual(parseStatusCell(raw), { kind: "ok", status: LeadWorkingStatus[status] }, raw);
    }
  });
  it("tolerates a one-letter slip in a long word, but never turns Not interested into Interested", () => {
    assert.deepEqual(parseStatusCell("Ringng"), { kind: "ok", status: "RINGING" });
    assert.deepEqual(parseStatusCell("Catlog Sent"), { kind: "ok", status: "CATALOG_SENT" });
    assert.deepEqual(parseStatusCell("Not Interested"), { kind: "ok", status: "NOT_INTERESTED" });
    assert.deepEqual(parseStatusCell("Interested"), { kind: "ok", status: "INTERESTED" });
  });
  it("a blank is a blank; a link or an unknown word is invalid, never a status", () => {
    assert.deepEqual(parseStatusCell(""), { kind: "blank" });
    assert.deepEqual(parseStatusCell(undefined), { kind: "blank" });
    assert.equal(parseStatusCell("https://drive.google.com/file/d/abc/view").kind, "invalid");
    assert.equal(parseStatusCell("Later maybe").kind, "invalid");
    assert.equal(parseStatusCell("Busy!").kind, "invalid");
  });
  it("does not change how the other columns of the sheet are detected", () => {
    const d = detectColumns(SHEET_HEADER);
    assert.equal(d.mapping.Name, "fullName");
    assert.equal(d.mapping.Mobile, "mobile");
    assert.equal(d.mapping.City, "city");
    assert.equal(d.mapping.State, "state");
    assert.equal(d.mapping.Status, "extra", "kept as file data on the lead");
  });
});

describe("Assignment column", () => {
  it("finds a telecaller by full name, username or an unambiguous first name, ignoring case and spaces", () => {
    for (const raw of ["Arun", " arun ", "ARUN"]) assert.deepEqual(resolveAssignee(raw, team), { kind: "ok", user: team.byKey.get("arun")![0] });
    assert.equal((resolveAssignee("Ravi Kumar", team) as { user: TelecallerRef }).user.id, "r1");
    assert.equal((resolveAssignee("chetan", team) as { user: TelecallerRef }).user.id, "c");
  });
  it("blank, Unassigned or a dash leaves the lead unassigned", () => {
    for (const raw of ["", "  ", "Unassigned", "-", "None", undefined]) assert.deepEqual(resolveAssignee(raw, team), { kind: "none" });
  });
  it("an unknown, inactive, ambiguous or non-name value is reported", () => {
    assert.equal(resolveAssignee("Zed", team).kind, "invalid");
    assert.match((resolveAssignee("Ravi", team) as { reason: string }).reason, /more than one/);
    assert.equal(resolveAssignee("https://drive.google.com/x", team).kind, "invalid");
  });
});

describe("one file row", () => {
  it("reads status and telecaller together, and Unassigned status with a telecaller is a new, assigned lead", () => {
    const r = readRowExtras({ Name: "A", Mobile: "9876543210", Status: "Unassigned", Assignment: "Arun" }, team);
    assert.equal(r.status, "NEW");
    assert.equal(r.assignee?.id, "a");
    assert.equal(r.problem, null);
  });
  it("blank cells (absent from the staged row) are a new, unassigned lead", () => {
    const r = readRowExtras({ Name: "A", Mobile: "9876543210" }, team);
    assert.deepEqual([r.status, r.assignee, r.problem], [null, null, null]);
  });
  it("an invalid status makes the row a problem instead of importing it", () => {
    assert.match(readRowExtras({ Status: "https://drive.google.com/x" }, team).problem ?? "", /not a lead status/);
  });
  it("an unknown telecaller does not reject the row: unassigned, status kept, flagged for the preview", () => {
    for (const [status, expected] of [["Ringing", "RINGING"], ["Catalog Sent", "CATALOG_SENT"], ["Unassigned", "NEW"]] as const) {
      const r = readRowExtras({ Status: status, Assignment: "Zed" }, team);
      assert.equal(r.problem, null);
      assert.equal(r.assignee, null);
      assert.equal(r.status, expected);
      assert.deepEqual(r.assigneeValue, { kind: "invalid", value: "Zed" });
    }
  });
  it("Status and Assignment together", () => {
    const r = readRowExtras({ Status: "Catalog Sent", Assignment: "chetan" }, team);
    assert.deepEqual([r.status, r.assignee?.id, r.problem], ["CATALOG_SENT", "c", null]);
    const s = readRowExtras({ Status: "Ringing", Assignment: "Yash" }, team);
    assert.deepEqual([s.status, s.assignee?.id], ["RINGING", "y"]);
  });
  it("a file that has a Tagging column keeps the older lenient reading (an unknown value sets nothing)", () => {
    const r = readRowExtras({ Tagging: "Member busy", Status: "https://x" }, team);
    assert.equal(r.status, null);
    assert.equal(r.problem, null);
  });
});
