import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { equalCounts } from "@/components/abandonment/assign-salesperson-dialog";

describe("equalCounts (equal distribution)", () => {
  it("7,277 leads over 3 telecallers -> 2,426 / 2,426 / 2,425, nothing lost", () => {
    const c = equalCounts(7277, 3);
    assert.deepEqual(c, [2426, 2426, 2425]);
    assert.equal(c.reduce((a, b) => a + b, 0), 7277);
  });
  it("counts differ by at most one, fewer leads than telecallers gives some 0, no telecaller gives nothing", () => {
    assert.deepEqual(equalCounts(100, 3), [34, 33, 33]);
    assert.deepEqual(equalCounts(2, 5), [1, 1, 0, 0, 0]);
    assert.deepEqual(equalCounts(10, 0), []);
  });
});
