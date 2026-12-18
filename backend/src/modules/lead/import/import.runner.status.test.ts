// What the import writes for the Status / Assignment / Tagging columns, through the real processChunk against an IN-MEMORY fake transaction (no database).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Role } from "../../../../generated/prisma/enums.js";
import { processChunk, type BatchContext } from "./import.runner.js";
import { buildTelecallerIndex, type TelecallerRef } from "./import.status.js";

const tc = (id: string, name: string, groupId: string | null, mgr: string | null): TelecallerRef => ({ id, name, username: name.toLowerCase(), groupId, teamManagerId: mgr });
const telecallers = buildTelecallerIndex([tc("a", "Arun", "g1", "m1"), tc("c", "Chetan", "g1", "m1"), tc("y", "Yash", null, null)]);
const ctx = (extra: Partial<BatchContext> = {}): BatchContext => ({ batchId: "b", mapping: { Name: "fullName", Mobile: "mobile", City: "city", State: "state", Status: "extra", Assignment: "extra", Tagging: "extra" }, segmentId: null, uploaderId: "admin", uploaderRole: Role.ADMIN, telecallers, ...extra });

async function run(rows: Record<string, string>[], c = ctx()) {
  const out = { leads: [] as any[], assignments: [] as any[], activities: [] as any[], outcomes: [] as any[] };
  const tx: any = {
    lead: { createMany: async ({ data }: any) => void out.leads.push(...data) },
    activity: { createMany: async ({ data }: any) => void out.activities.push(...data) },
    leadAssignment: { createMany: async ({ data }: any) => void out.assignments.push(...data) },
    leadSegment: { createMany: async () => ({ count: 0 }) },
    leadImportBatch: { update: async () => ({}) },
    $executeRaw: async (_s: TemplateStringsArray, ids: number[], statuses: string[], reasons: (string | null)[]) => void ids.forEach((id, i) => out.outcomes.push({ id, status: statuses[i], reason: reasons[i] })),
  };
  const result = await processChunk(tx, c, rows.map((data, i) => ({ id: i + 1, rowNumber: i + 2, data })), new Map([["Customer Import", "src"]]));
  return { ...out, result };
}
const phone = (i: number) => `98765432${String(i).padStart(2, "0")}`;
const row = (i: number, extra: Record<string, string>) => ({ Name: `Lead ${i}`, Mobile: phone(i), City: "Pune", State: "MH", ...extra });

describe("Status + Assignment columns", () => {
  it("New / Ringing / Catalog Sent / Unassigned with and without a telecaller", async () => {
    const r = await run([
      row(1, { Status: "Ringing", Assignment: "Arun" }),
      row(2, { Status: "Catalog Sent", Assignment: "Chetan" }),
      row(3, { Status: "Unassigned" }),
      row(4, { Status: "New", Assignment: "Yash" }),
      row(5, { Status: "Catalog Sent" }),
    ]);
    assert.equal(r.result.created, 5);
    const view = r.leads.map((l) => [l.lastName, l.workingStatus, l.ownerId, l.groupId, l.assignedManagerId]);
    assert.deepEqual(view, [
      ["1", "RINGING", "a", "g1", "m1"],
      ["2", "CATALOG_SENT", "c", "g1", "m1"],
      ["3", "NEW", undefined, undefined, undefined], // Unassigned -> New
      ["4", "ASSIGNED", "y", undefined, undefined], // a New lead with a telecaller is ASSIGNED underneath, as a normal assignment does
      ["5", "CATALOG_SENT", undefined, undefined, undefined],
    ]);
    assert.equal(r.assignments.length, 3);
    assert.ok(r.assignments.every((a) => a.isCurrent && a.assignedById === "admin"));
    assert.deepEqual(r.assignments.map((a) => a.userId).sort(), ["a", "c", "y"]);
  });
  it("an unknown telecaller imports the lead UNASSIGNED with its own status (no rejection)", async () => {
    const r = await run([row(1, { Status: "Ringing", Assignment: "Zed" }), row(2, { Status: "Catalog Sent", Assignment: "https://drive.google.com/x" })]);
    assert.equal(r.result.created, 2);
    assert.equal(r.result.failed, 0);
    assert.deepEqual(r.leads.map((l) => [l.workingStatus, l.ownerId]), [["RINGING", undefined], ["CATALOG_SENT", undefined]]);
    assert.equal(r.assignments.length, 0);
  });
  it("an invalid status is the only thing that rejects the row, with its reason", async () => {
    const r = await run([row(1, { Status: "https://drive.google.com/x", Assignment: "Arun" }), row(2, { Status: "Ringing" })]);
    assert.equal(r.result.created, 1);
    assert.equal(r.result.failed, 1);
    assert.match(r.outcomes.find((o) => o.status === "FAILED").reason, /not a lead status/);
  });
  it("the file's own Status and Assignment text stays on the lead", async () => {
    const r = await run([row(1, { Status: "Ringing", Assignment: "Zed" })]);
    assert.deepEqual([r.leads[0].importData.extra.Status, r.leads[0].importData.extra.Assignment], ["Ringing", "Zed"]);
  });
  it("a Manager's import: named telecaller is the owner, every other lead goes to the manager as before", async () => {
    const r = await run([row(1, { Status: "Ringing", Assignment: "Arun" }), row(2, { Status: "New" })], ctx({ uploaderId: "m1", uploaderRole: Role.MANAGER }));
    assert.deepEqual(r.leads.map((l) => [l.ownerId, l.assignedManagerId]), [["a", "m1"], [undefined, "m1"]]);
    assert.deepEqual(r.assignments.map((a) => a.userId).sort(), ["a", "m1"]);
  });
});

describe("Tagging-based files are unchanged", () => {
  const m = { Name: "fullName", Mobile: "mobile", Tagging: "extra", Feedback: "requirement" } as const;
  it("Tagging sets the status; Feedback never does; unknown and blank Tagging leave the default; no assignment", async () => {
    const r = await run(
      [{ Name: "A 1", Mobile: phone(1), Tagging: "Ringing", Feedback: "Interested" }, { Name: "B 2", Mobile: phone(2), Tagging: "Not Interested" }, { Name: "C 3", Mobile: phone(3), Tagging: "Member busy" }, { Name: "D 4", Mobile: phone(4) }],
      ctx({ mapping: { ...m }, telecallers: undefined }),
    );
    assert.equal(r.result.created, 4);
    assert.equal(r.result.failed, 0);
    assert.deepEqual(r.leads.map((l) => l.workingStatus), ["RINGING", "NOT_INTERESTED", undefined, undefined]);
    assert.ok(r.leads.every((l) => l.ownerId === undefined));
  });
  it("a Tagging column wins over a Status column in the same file (older behaviour kept)", async () => {
    const r = await run([{ Name: "A 1", Mobile: phone(1), Tagging: "Busy", Status: "https://x" }], ctx({ mapping: { ...m, Status: "extra" } }));
    assert.equal(r.result.failed, 0);
    assert.equal(r.leads[0].workingStatus, "BUSY");
  });
});
