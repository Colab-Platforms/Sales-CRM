// "Assign telecallers" on the Abandoned Leads page (equal / manual counts, filters or ticked ids, reassignment, big chunked job) against a REAL isolated Postgres.
// Run ONLY through the isolated launcher: it refuses to run unless the database is crm_iso.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import LeadService from "../lead/lead.service.js";
import AbandonmentService from "./abandonment.service.js";
import { seedRecordingWorld, type SeededWorld } from "./recording-export.seed.js";
import { validateAssignPlan, validateListAbandonmentsQuery } from "./abandonment.validators.js";

before(async () => {
  const [{ db }] = await prisma.$queryRawUnsafe<{ db: string }[]>("select current_database()::text as db");
  if (db !== "crm_iso") throw new Error(`GUARD: these tests only run against crm_iso (got ${db})`);
});
after(() => prisma.$disconnect());

const service = new AbandonmentService(prisma as never, new LeadService(), null);
const as = (u: { id: string; username: string; role: string }) => ({ id: u.id, username: u.username, role: u.role as Role });
const filters = () => validateListAbandonmentsQuery({ dateRange: "all" }).value!;
const prefix = (w: SeededWorld) => `EXP-${w.tag}-`;

async function team(w: SeededWorld, names: string[]) {
  const out: { id: string; name: string }[] = [];
  for (const [i, name] of names.entries()) out.push({ id: (await prisma.user.create({ data: { name, username: `ap-${w.tag}-${i}`, role: Role.SALESPERSON, reportingManagerId: w.manager.id } })).id, name });
  return out;
}
const ids = async (w: SeededWorld) => (await prisma.abandonment.findMany({ where: { lead: { leadNumber: { startsWith: prefix(w) } } }, select: { id: true }, orderBy: { id: "asc" } })).map((a) => a.id);
const owners = async (w: SeededWorld) => new Map((await prisma.lead.groupBy({ by: ["ownerId"], where: { leadNumber: { startsWith: prefix(w) } }, _count: { _all: true } })).map((r) => [r.ownerId, r._count._all]));
async function finish(user: ReturnType<typeof as>, result: Awaited<ReturnType<AbandonmentService["planTelecallerAssignment"]>>) {
  if (!("job" in result) || !result.job) return result;
  for (let i = 0; i < 600; i++) {
    const j = service.getAssignmentJob(user, result.job.id);
    if (j.status === "DONE") return j;
    if (j.status === "FAILED") throw new Error(j.error ?? "failed");
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("job did not finish");
}

describe("Abandoned Leads - assign telecallers plan", () => {
  it("validator: needs either ids or filters, never both", () => {
    const base = { mode: "ROUND_ROBIN", salespersonIds: ["8b4e2a52-5f3a-4d3a-9a0b-0d8b2f5b6a11"] };
    assert.ok(validateAssignPlan({ ...base }).error);
    assert.ok(validateAssignPlan({ ...base, abandonmentIds: ["8b4e2a52-5f3a-4d3a-9a0b-0d8b2f5b6a12"], filters: {} }).error);
    assert.ok(!validateAssignPlan({ ...base, filters: { dateRange: "all" } }).error);
  });

  it("filters + equal distribution over a big pool runs as a chunked job: 1,600 leads (5 un-ticked) over 3 -> 532 / 532 / 531; un-ticked leads stay untouched", { timeout: 180_000 }, async () => {
    const w = await seedRecordingWorld(prisma, { leads: 1600, callsPerLead: 1, days: 3 });
    try {
      const t = await team(w, ["A", "B", "C"]);
      const manager = as(w.manager);
      const all = await ids(w);
      const exclude = all.slice(0, 5); // 5 un-ticked
      const body = { filters: filters(), excludeIds: exclude, mode: "ROUND_ROBIN" as const, salespersonIds: t.map((x) => x.id), apply: false };
      const preview = await service.planTelecallerAssignment(manager, body);
      assert.equal(preview.total, 1595);
      assert.deepEqual(preview.groups[0]!.distribution.map((d) => d.count), [532, 532, 531]);
      const started = await service.planTelecallerAssignment(manager, { ...body, apply: true, expectedTotal: preview.total });
      assert.ok("job" in started && started.job, "over 1,500 leads is a background job");
      const done = await finish(manager, started);
      assert.equal((done as { assignedCount: number }).assignedCount, 1595);
      const counts = await owners(w);
      assert.deepEqual(t.map((x) => counts.get(x.id) ?? 0), [532, 532, 531]);
      assert.equal(counts.get(null), 5, "the un-ticked leads were not assigned");
      assert.equal(await prisma.leadAssignment.count({ where: { lead: { leadNumber: { startsWith: prefix(w) } }, isCurrent: true } }), 1595);
      // retrying the same plan is safe: nothing changes, no duplicate history
      const again = await finish(manager, await service.planTelecallerAssignment(manager, { ...body, apply: true }));
      assert.equal((again as { assignedCount: number }).assignedCount, 0);
      assert.equal((again as { unchangedCount: number }).unchangedCount, 1595);
      assert.equal(await prisma.leadAssignment.count({ where: { lead: { leadNumber: { startsWith: prefix(w) } } } }), 1595);
    } finally {
      await w.cleanup();
    }
  });

  it("manual counts: must add up exactly; already-assigned leads are REASSIGNED with the old assignment closed and a REASSIGNMENT activity", async () => {
    const w = await seedRecordingWorld(prisma, { leads: 30, callsPerLead: 1, days: 3 });
    try {
      const [a, b, c] = await team(w, ["A", "B", "C"]);
      const manager = as(w.manager);
      const all = await ids(w);
      const first = await service.planTelecallerAssignment(manager, { abandonmentIds: all, mode: "ROUND_ROBIN", salespersonIds: [a!.id, b!.id], apply: true });
      assert.ok("assignedCount" in first && first.assignedCount === 30);
      await assert.rejects(() => service.planTelecallerAssignment(manager, { abandonmentIds: all, mode: "MANUAL", salespersonIds: [c!.id], counts: [{ salespersonId: c!.id, count: 29 }], apply: true }), /counts add up to 29/);
      const move = await service.planTelecallerAssignment(manager, { abandonmentIds: all, mode: "MANUAL", salespersonIds: [c!.id, a!.id], counts: [{ salespersonId: c!.id, count: 20 }, { salespersonId: a!.id, count: 10 }], apply: true });
      assert.ok("assignedCount" in move);
      const counts = await owners(w);
      assert.equal(counts.get(c!.id), 20);
      assert.equal(counts.get(a!.id), 10);
      assert.equal(counts.get(b!.id) ?? 0, 0);
      const lead = await prisma.lead.findFirstOrThrow({ where: { leadNumber: { startsWith: prefix(w) }, ownerId: c!.id }, select: { id: true } });
      const history = await prisma.leadAssignment.findMany({ where: { leadId: lead.id }, orderBy: { assignedAt: "asc" } });
      assert.equal(history.filter((h) => h.isCurrent).length, 1, "exactly one current assignment");
      assert.equal(history.at(-1)!.isCurrent, true);
      assert.ok(history.length >= 2 && history.filter((h) => !h.isCurrent).every((h) => h.unassignedAt), "the previous assignment is kept as closed history");
      assert.ok((await prisma.activity.count({ where: { leadId: lead.id, type: "REASSIGNMENT" } })) >= 1);
      // retry
      const retry = await service.planTelecallerAssignment(manager, { abandonmentIds: all, mode: "MANUAL", salespersonIds: [c!.id, a!.id], counts: [{ salespersonId: c!.id, count: 20 }, { salespersonId: a!.id, count: 10 }], apply: true });
      assert.ok("assignedCount" in retry && retry.assignedCount === 0 && retry.unchangedCount === 30);
    } finally {
      await w.cleanup();
    }
  });

  it("permissions: a telecaller is refused; a manager cannot use a telecaller outside their team", async () => {
    const w = await seedRecordingWorld(prisma, { leads: 5, callsPerLead: 1, days: 3 });
    try {
      const outsider = await prisma.user.create({ data: { name: "Outside", username: `ap-out-${w.tag}`, role: Role.SALESPERSON } });
      const all = await ids(w);
      await assert.rejects(() => service.planTelecallerAssignment(as(w.telecaller), { abandonmentIds: all, mode: "ROUND_ROBIN", salespersonIds: [outsider.id], apply: false }), /permission/);
      await assert.rejects(() => service.planTelecallerAssignment(as(w.manager), { abandonmentIds: all, mode: "ROUND_ROBIN", salespersonIds: [outsider.id], apply: true }));
      assert.equal((await owners(w)).get(outsider.id) ?? 0, 0);
      await assert.rejects(() => service.planTelecallerAssignment(as(w.manager), { abandonmentIds: all, mode: "ROUND_ROBIN", salespersonIds: [outsider.id], expectedTotal: 4, apply: false }));
    } finally {
      await w.cleanup();
    }
  });
});

describe("Abandoned Leads - Round Robin vs Equal vs Manual (one-time Assign Salesperson)", () => {
  const sortedLeadIds = async (w: SeededWorld) => (await prisma.lead.findMany({ where: { leadNumber: { startsWith: prefix(w) } }, select: { id: true } })).map((l) => l.id).sort();
  const ownersInOrder = async (leadIds: string[]) => {
    const rows = await prisma.lead.findMany({ where: { id: { in: leadIds } }, select: { id: true, ownerId: true } });
    const by = new Map(rows.map((r) => [r.id, r.ownerId]));
    return leadIds.map((id) => by.get(id));
  };

  it("Round Robin deals in turn A B C A B C ...; the remainder goes to the first telecallers; Equal hands out blocks with the same counts", async () => {
    const w = await seedRecordingWorld(prisma, { leads: 10, callsPerLead: 1, days: 3 });
    try {
      const [a, b, c] = await team(w, ["A", "B", "C"]);
      const manager = as(w.manager);
      const all = await ids(w);
      const people = [a!.id, b!.id, c!.id];
      const lead = await sortedLeadIds(w);
      const preview = await service.planTelecallerAssignment(manager, { abandonmentIds: all, mode: "ROUND_ROBIN", salespersonIds: people, apply: false });
      assert.deepEqual(preview.groups[0]!.distribution.map((d) => d.count), [4, 3, 3]);
      await service.planTelecallerAssignment(manager, { abandonmentIds: all, mode: "ROUND_ROBIN", salespersonIds: people, apply: true });
      assert.deepEqual(await ownersInOrder(lead), [0, 1, 2, 0, 1, 2, 0, 1, 2, 0].map((i) => people[i]), "sequential, in the order ticked");
      assert.ok((await prisma.leadAssignment.findMany({ where: { leadId: { in: lead }, isCurrent: true } })).every((h) => h.assignmentType === "ROUND_ROBIN" && h.assignedById === w.manager.id));

      // reassign the SAME (already assigned) leads with Equal: blocks 4 / 3 / 3 in order, previous assignments closed, one current row each
      await service.planTelecallerAssignment(manager, { abandonmentIds: all, mode: "EQUAL", salespersonIds: people, apply: true });
      assert.deepEqual(await ownersInOrder(lead), [0, 0, 0, 0, 1, 1, 1, 2, 2, 2].map((i) => people[i]));
      assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: lead }, isCurrent: true } }), 10);
      assert.ok((await prisma.leadAssignment.count({ where: { leadId: { in: lead }, isCurrent: false, unassignedAt: { not: null } } })) >= 6, "moved leads keep their closed history");
      assert.ok((await prisma.activity.count({ where: { leadId: { in: lead }, type: "REASSIGNMENT" } })) >= 6);

      // and Round Robin again over a different, reordered selection of telecallers reassigns once more
      await service.planTelecallerAssignment(manager, { abandonmentIds: all, mode: "ROUND_ROBIN", salespersonIds: [c!.id, a!.id], apply: true });
      assert.deepEqual(await ownersInOrder(lead), [0, 1, 0, 1, 0, 1, 0, 1, 0, 1].map((i) => [c!.id, a!.id][i]));
      assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: lead }, isCurrent: true } }), 10, "exactly one current assignment per lead");
    } finally {
      await w.cleanup();
    }
  });

  it("Round Robin over a big filtered selection (1,601 leads) runs as a chunked job: 534 / 534 / 533, still in turn", { timeout: 180_000 }, async () => {
    const w = await seedRecordingWorld(prisma, { leads: 1601, callsPerLead: 1, days: 3 });
    try {
      const [a, b, c] = await team(w, ["A", "B", "C"]);
      const manager = as(w.manager);
      const people = [a!.id, b!.id, c!.id];
      const started = await service.planTelecallerAssignment(manager, { filters: filters(), excludeIds: [], mode: "ROUND_ROBIN", salespersonIds: people, apply: true });
      assert.ok("job" in started && started.job, "a big save is a background job");
      await finish(manager, started);
      const lead = await sortedLeadIds(w);
      const owners = await ownersInOrder(lead);
      assert.deepEqual(people.map((p) => owners.filter((o) => o === p).length), [534, 534, 533]);
      assert.deepEqual(owners.slice(0, 6), [0, 1, 2, 0, 1, 2].map((i) => people[i]));
      assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: lead }, isCurrent: true } }), 1601);
    } finally {
      await w.cleanup();
    }
  });

  it("the same Round Robin request sent twice at once never doubles history or changes the result", async () => {
    const w = await seedRecordingWorld(prisma, { leads: 40, callsPerLead: 1, days: 3 });
    try {
      const [a, b, c] = await team(w, ["A", "B", "C"]);
      const manager = as(w.manager);
      const all = await ids(w);
      const people = [a!.id, b!.id, c!.id];
      const body = { abandonmentIds: all, mode: "ROUND_ROBIN" as const, salespersonIds: people, apply: true };
      const [r1, r2] = await Promise.all([service.planTelecallerAssignment(manager, body), service.planTelecallerAssignment(manager, body)]);
      const assigned = [r1, r2].reduce((n, r) => n + ("assignedCount" in r ? (r.assignedCount ?? 0) : 0), 0);
      assert.equal(assigned, 40, "each lead is assigned by exactly one of the two requests");
      const lead = await sortedLeadIds(w);
      const owners = await ownersInOrder(lead);
      assert.deepEqual(people.map((p) => owners.filter((o) => o === p).length), [14, 13, 13]);
      assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: lead } } }), 40, "no duplicate history rows");
    } finally {
      await w.cleanup();
    }
  });
});
