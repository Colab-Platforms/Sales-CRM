import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateAssignPlanSchema, validateBulkAssignManagerSchema, validateBulkAssignSalespersonSchema, validateBulkDeletePreviewSchema, validateBulkDeleteSchema } from "./lead.validators.js";

const id = "11111111-1111-4111-8111-111111111111";

describe("select all across all pages: an empty filter means every lead the caller may see - for ASSIGNING only", () => {
  it("assign to a salesperson / manager and Assign Telecallers accept an empty filter", () => {
    assert.ok(!validateBulkAssignSalespersonSchema({ filter: {}, method: "MANUAL", salespersonId: id }).error);
    assert.ok(!validateBulkAssignManagerSchema({ filter: {}, method: "MANUAL", managerId: id }).error);
    assert.ok(!validateAssignPlanSchema({ groups: [{ filter: {}, mode: "ROUND_ROBIN", salespersonIds: [id] }] }).error);
  });
  it("a real filter still works, and an unknown filter key is still refused", () => {
    assert.ok(!validateBulkAssignSalespersonSchema({ filter: { workingStatus: "RINGING" }, method: "MANUAL", salespersonId: id }).error);
    assert.ok(validateBulkAssignSalespersonSchema({ filter: { bogus: 1 }, method: "MANUAL", salespersonId: id }).error);
  });
  it("deleting by an empty filter is STILL refused (Delete All Leads stays the separate typed-confirmation action)", () => {
    assert.ok(validateBulkDeleteSchema({ filter: {}, expectedCount: 5, confirm: true }).error);
    assert.ok(validateBulkDeletePreviewSchema({ filter: {} }).error);
    assert.ok(!validateBulkDeletePreviewSchema({ filter: { search: "x" } }).error);
  });
});
