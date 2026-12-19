import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AssignPlanError, distribution, planGroup } from "./lead.assign-plan.js";

const leads = (n: number) => Array.from({ length: n }, (_, i) => `lead-${String(i).padStart(4, "0")}`);
const counts = (plan: ReturnType<typeof planGroup>, people: string[]) => distribution(plan, people).map((d) => d.count);

describe("round robin", () => {
  it("120 leads over 3 telecallers: 40 / 40 / 40", () => {
    assert.deepEqual(counts(planGroup({ mode: "ROUND_ROBIN", salespersonIds: ["arun", "chetan", "yash"] }, leads(120)), ["arun", "chetan", "yash"]), [40, 40, 40]);
  });
  it("100 leads over 3 telecallers: 34 / 33 / 33, the extra one going to the first", () => {
    assert.deepEqual(counts(planGroup({ mode: "ROUND_ROBIN", salespersonIds: ["arun", "chetan", "yash"] }, leads(100)), ["arun", "chetan", "yash"]), [34, 33, 33]);
  });
  it("every lead exactly once, in a deterministic order", () => {
    const ids = leads(101);
    const a = planGroup({ mode: "ROUND_ROBIN", salespersonIds: ["x", "y"] }, ids);
    const b = planGroup({ mode: "ROUND_ROBIN", salespersonIds: ["x", "y"] }, ids);
    assert.deepEqual(a, b);
    assert.deepEqual(a.map((p) => p.leadId), ids);
    assert.equal(new Set(a.map((p) => p.leadId)).size, ids.length);
  });
  it("a telecaller chosen twice counts once; one telecaller gets everything", () => {
    assert.deepEqual(counts(planGroup({ mode: "ROUND_ROBIN", salespersonIds: ["x", "x"] }, leads(5)), ["x"]), [5]);
  });
});

describe("manual counts", () => {
  const people = ["arun", "chetan", "yash"];
  it("120 leads as 60 / 40 / 20 hands the leads out in order", () => {
    const ids = leads(120);
    const plan = planGroup({ mode: "MANUAL", salespersonIds: people, counts: [{ salespersonId: "arun", count: 60 }, { salespersonId: "chetan", count: 40 }, { salespersonId: "yash", count: 20 }] }, ids);
    assert.deepEqual(counts(plan, people), [60, 40, 20]);
    assert.deepEqual(plan.map((p) => p.leadId), ids);
    assert.equal(plan[0]!.salespersonId, "arun");
    assert.equal(plan[119]!.salespersonId, "yash");
  });
  it("counts that do not add up to the selection are refused with the numbers", () => {
    assert.throws(() => planGroup({ mode: "MANUAL", salespersonIds: people, counts: [{ salespersonId: "arun", count: 60 }, { salespersonId: "chetan", count: 40 }, { salespersonId: "yash", count: 10 }] }, leads(120)), /add up to 110, but 120/);
  });
  it("refuses a negative or fractional count, a duplicate and a telecaller that was not chosen", () => {
    const bad = (c: { salespersonId: string; count: number }[]) => () => planGroup({ mode: "MANUAL", salespersonIds: ["arun", "chetan"], counts: c }, leads(2));
    assert.throws(bad([{ salespersonId: "arun", count: -1 }, { salespersonId: "chetan", count: 3 }]), AssignPlanError);
    assert.throws(bad([{ salespersonId: "arun", count: 1.5 }, { salespersonId: "chetan", count: 0.5 }]), AssignPlanError);
    assert.throws(bad([{ salespersonId: "arun", count: 1 }, { salespersonId: "arun", count: 1 }]), /twice/);
    assert.throws(bad([{ salespersonId: "zed", count: 2 }]), /not selected/);
  });
  it("a telecaller left out of the counts gets nothing", () => {
    assert.deepEqual(counts(planGroup({ mode: "MANUAL", salespersonIds: ["arun", "chetan"], counts: [{ salespersonId: "arun", count: 2 }] }, leads(2)), ["arun", "chetan"]), [2, 0]);
  });
});

describe("guards", () => {
  it("needs a telecaller and at least one lead", () => {
    assert.throws(() => planGroup({ mode: "ROUND_ROBIN", salespersonIds: [] }, leads(3)), /at least one telecaller/);
    assert.throws(() => planGroup({ mode: "ROUND_ROBIN", salespersonIds: ["x"] }, []), /no leads/);
  });
});

describe("equal distribution (blocks)", () => {
  const people = ["arun", "chetan", "yash"];
  it("100 leads over 3: 34 / 33 / 33, handed out in blocks in order", () => {
    const ids = leads(100);
    const plan = planGroup({ mode: "EQUAL", salespersonIds: people }, ids);
    assert.deepEqual(counts(plan, people), [34, 33, 33]);
    assert.deepEqual(plan.map((p) => p.leadId), ids);
    assert.deepEqual([plan[0]!.salespersonId, plan[33]!.salespersonId, plan[34]!.salespersonId, plan[66]!.salespersonId, plan[67]!.salespersonId, plan[99]!.salespersonId], ["arun", "arun", "chetan", "chetan", "yash", "yash"]);
  });
  it("7,277 leads over 3: 2,426 / 2,426 / 2,425; fewer leads than telecallers leaves some with 0; never loses a lead", () => {
    assert.deepEqual(counts(planGroup({ mode: "EQUAL", salespersonIds: people }, leads(7277)), people), [2426, 2426, 2425]);
    assert.deepEqual(counts(planGroup({ mode: "EQUAL", salespersonIds: people }, leads(2)), people), [1, 1, 0]);
  });
  it("round robin deals in turn (A B C A B C A), unlike the blocks of equal distribution", () => {
    const plan = planGroup({ mode: "ROUND_ROBIN", salespersonIds: people }, leads(7));
    assert.deepEqual(plan.map((p) => p.salespersonId), ["arun", "chetan", "yash", "arun", "chetan", "yash", "arun"]);
  });
});
