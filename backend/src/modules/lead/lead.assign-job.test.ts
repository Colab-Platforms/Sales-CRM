import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAssignJob, startAssignJob } from "./lead.assign-job.js";
import { planGroup } from "./lead.assign-plan.js";

const wait = async (id: string, user: string) => {
  for (let i = 0; i < 500; i++) { const j = getAssignJob(id, user)!; if (j.status !== "RUNNING") return j; await new Promise((r) => setTimeout(r, 5)); }
  throw new Error("job did not finish");
};

describe("big assignment job", () => {
  it("11,680 leads over 2 telecallers: 5,840 each, applied in chunks of 1,000, progress reported", async () => {
    const ids = Array.from({ length: 11_680 }, (_, i) => `l${String(i).padStart(5, "0")}`);
    const plan = planGroup({ mode: "ROUND_ROBIN", salespersonIds: ["aayush", "shreya"] }, ids);
    const sizes: number[] = [];
    const per: Record<string, number> = {};
    const job = startAssignJob("u1", plan, async (chunk) => { sizes.push(chunk.length); for (const p of chunk) per[p.salespersonId] = (per[p.salespersonId] ?? 0) + 1; return { assignedCount: chunk.length, unchangedCount: 0 }; });
    assert.equal(job.status, "RUNNING");
    const done = await wait(job.id, "u1");
    assert.equal(done.status, "DONE");
    assert.deepEqual(per, { aayush: 5840, shreya: 5840 });
    assert.equal(sizes.length, 12);
    assert.ok(sizes.every((s) => s <= 1000));
    assert.deepEqual([done.total, done.processed, done.assignedCount], [11_680, 11_680, 11_680]);
  });
  it("a failing chunk stops the job, keeps what was saved, and says so; re-running skips what is done", async () => {
    const plan = Array.from({ length: 5000 }, (_, i) => ({ leadId: `l${i}`, salespersonId: "a" }));
    const saved = new Set<string>();
    let calls = 0;
    const apply = (failAt: number) => async (chunk: typeof plan) => { calls++; if (calls === failAt) throw new Error("connection lost"); let a = 0; for (const p of chunk) if (!saved.has(p.leadId)) { saved.add(p.leadId); a++; } return { assignedCount: a, unchangedCount: chunk.length - a }; };
    const first = await wait(startAssignJob("u2", plan, apply(3)).id, "u2");
    assert.equal(first.status, "FAILED");
    assert.equal(first.assignedCount, 2000);
    assert.match(first.error!, /connection lost.*2,000.*already assigned.*run it again/s);
    const again = await wait(startAssignJob("u2", plan, apply(0)).id, "u2");
    assert.deepEqual([again.status, again.assignedCount, again.unchangedCount], ["DONE", 3000, 2000]);
    assert.equal(saved.size, 5000, "every lead once");
  });
  it("a job is visible only to the user who started it", async () => {
    const job = startAssignJob("owner", [1], async () => ({ assignedCount: 1, unchangedCount: 0 }));
    assert.equal(getAssignJob(job.id, "someone-else"), null);
  });
});
