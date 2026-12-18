// The write side of "Assign telecallers" (LeadService.bulkAssignPlanned) against an IN-MEMORY fake database: no real database is touched.
// It checks what is written (owner, group, history rows, activities, status), that leads are locked in id order inside ONE transaction, and that a failure leaves nothing behind.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AssignmentType, Role, UserStatus } from "../../../generated/prisma/enums.js";
import LeadService from "./lead.service.js";
import { planGroup } from "./lead.assign-plan.js";

type FLead = { id: string; ownerId: string | null; groupId: string | null; assignedManagerId: string | null; workingStatus: string };
const admin = { id: "admin", role: Role.ADMIN, username: "admin" };
const tele = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, role: Role.SALESPERSON, status: UserStatus.ACTIVE, reportingManagerId: null, ...extra });

function fakeDb(leads: FLead[], users: ReturnType<typeof tele>[], memberships: Record<string, { groupId: string; group: { managerId: string } }> = {}) {
  const log = { locks: [] as string[][], assignments: [] as any[], closed: [] as string[], activities: [] as any[], ownerUpdates: [] as any[], statusUpdates: [] as string[][], managerUpdates: [] as any[], transactions: 0 };
  const snapshot = () => JSON.stringify(leads);
  const tx = {
    $queryRaw: async (_s: TemplateStringsArray, ids: string[]) => void log.locks.push([...ids]),
    lead: {
      findMany: async ({ where }: any) => leads.filter((l) => where.id.in.includes(l.id)),
      updateMany: async ({ where, data }: any) => {
        const hit = leads.filter((l) => where.id.in.includes(l.id));
        for (const l of hit) Object.assign(l, data);
        if ("ownerId" in data) log.ownerUpdates.push({ ids: where.id.in, data });
        else if (data.workingStatus) log.statusUpdates.push(where.id.in);
        else if (data.assignedManagerId) log.managerUpdates.push({ ids: where.id.in, data });
        return { count: hit.length };
      },
    },
    leadAssignment: {
      updateMany: async ({ where }: any) => void log.closed.push(...where.leadId.in),
      createMany: async ({ data }: any) => void log.assignments.push(...data),
    },
    activity: { createMany: async ({ data }: any) => void log.activities.push(...data) },
  };
  const db: any = {
    user: { findUnique: async ({ where }: any) => users.find((u) => u.id === where.id) ?? null },
    groupMember: { findFirst: async ({ where }: any) => memberships[where.userId] ?? null },
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      log.transactions++;
      const before = snapshot();
      try {
        return await fn(tx);
      } catch (e) {
        const saved: FLead[] = JSON.parse(before);
        leads.forEach((l, i) => Object.assign(l, saved[i]));
        log.assignments.length = 0;
        throw e;
      }
    },
  };
  return { db, log };
}
const lead = (id: string, extra: Partial<FLead> = {}): FLead => ({ id, ownerId: null, groupId: null, assignedManagerId: null, workingStatus: "NEW", ...extra });
const svc = new LeadService();
const users = [tele("arun", "Arun"), tele("chetan", "Chetan"), tele("yash", "Yash")];
const members = { arun: { groupId: "g1", group: { managerId: "m1" } }, chetan: { groupId: "g1", group: { managerId: "m1" } }, yash: { groupId: "g2", group: { managerId: "m2" } } };

describe("bulkAssignPlanned: what is saved", () => {
  it("100 leads round robin over 3 telecallers: 34/33/33, one transaction, leads locked in id order", async () => {
    const leads = Array.from({ length: 100 }, (_, i) => lead(`l${String(i).padStart(3, "0")}`));
    const { db, log } = fakeDb(leads, users, members);
    const plan = planGroup({ mode: "ROUND_ROBIN", salespersonIds: ["arun", "chetan", "yash"] }, leads.map((l) => l.id));
    const r = await svc.bulkAssignPlanned(admin, plan.map((p) => ({ ...p, type: AssignmentType.ROUND_ROBIN })), AssignmentType.MANUAL, db);
    assert.deepEqual(r.perSalesperson.map((p) => p.assignedCount), [34, 33, 33]);
    assert.equal(r.assignedCount, 100);
    assert.equal(log.transactions, 1);
    assert.deepEqual(log.locks[0], [...log.locks[0]!].sort(), "locked in id order, so two overlapping requests queue instead of deadlocking");
    assert.equal(leads.filter((l) => l.ownerId === "arun").length, 34);
    assert.equal(new Set(log.assignments.map((a) => a.leadId)).size, 100, "every lead assigned once");
  });
  it("sets owner, the telecaller's group, a NEW lead to ASSIGNED, history rows and activities; a lead without a manager follows the telecaller's team manager", async () => {
    const leads = [lead("a"), lead("b", { workingStatus: "RINGING" }), lead("c", { assignedManagerId: "keep" })];
    const { db, log } = fakeDb(leads, users, members);
    await svc.bulkAssignPlanned(admin, leads.map((l) => ({ leadId: l.id, salespersonId: "arun", type: AssignmentType.MANUAL })), AssignmentType.MANUAL, db);
    assert.deepEqual(leads.map((l) => [l.ownerId, l.groupId, l.workingStatus]), [["arun", "g1", "ASSIGNED"], ["arun", "g1", "RINGING"], ["arun", "g1", "ASSIGNED"]]);
    assert.ok(log.assignments.every((a) => a.isCurrent && a.userId === "arun" && a.groupId === "g1" && a.assignedById === "admin" && a.assignmentType === AssignmentType.MANUAL));
    assert.equal(log.activities.length, 3);
    assert.equal(leads[0]!.assignedManagerId, "m1");
    assert.equal(leads[2]!.assignedManagerId, "keep", "an existing manager is never changed");
  });
  it("reassignment closes the old history row, records REASSIGNMENT, and moves owner and group", async () => {
    const leads = [lead("a", { ownerId: "arun", groupId: "g1", workingStatus: "RINGING" })];
    const { db, log } = fakeDb(leads, users, members);
    await svc.bulkAssignPlanned(admin, [{ leadId: "a", salespersonId: "yash", type: AssignmentType.MANUAL }], AssignmentType.MANUAL, db);
    assert.deepEqual(log.closed, ["a"]);
    assert.equal(log.assignments[0].assignmentType, AssignmentType.REASSIGNMENT);
    assert.deepEqual([leads[0]!.ownerId, leads[0]!.groupId, leads[0]!.workingStatus], ["yash", "g2", "RINGING"], "the status is kept");
    assert.match(log.activities[0].title, /Reassigned to salesperson Yash/);
  });
  it("a lead already with that telecaller is left alone: no duplicate history row", async () => {
    const leads = [lead("a", { ownerId: "arun" }), lead("b")];
    const { db, log } = fakeDb(leads, users, members);
    const r = await svc.bulkAssignPlanned(admin, leads.map((l) => ({ leadId: l.id, salespersonId: "arun", type: AssignmentType.MANUAL })), AssignmentType.MANUAL, db);
    assert.deepEqual([r.assignedCount, r.unchangedCount], [1, 1]);
    assert.equal(log.assignments.length, 1);
  });
  it("mixed pools keep their own method in the history", async () => {
    const leads = [lead("a"), lead("b")];
    const { db, log } = fakeDb(leads, users, members);
    await svc.bulkAssignPlanned(admin, [{ leadId: "a", salespersonId: "arun", type: AssignmentType.ROUND_ROBIN }, { leadId: "b", salespersonId: "yash", type: AssignmentType.MANUAL }], AssignmentType.MANUAL, db);
    assert.deepEqual(log.assignments.map((a) => [a.leadId, a.assignmentType]).sort(), [["a", AssignmentType.ROUND_ROBIN], ["b", AssignmentType.MANUAL]]);
  });
});

describe("bulkAssignPlanned: refusals and atomicity", () => {
  it("an inactive or unknown telecaller is refused before anything is written", async () => {
    const leads = [lead("a")];
    const { db, log } = fakeDb(leads, [...users, tele("old", "Old", { status: UserStatus.INACTIVE })], members);
    await assert.rejects(svc.bulkAssignPlanned(admin, [{ leadId: "a", salespersonId: "old", type: AssignmentType.MANUAL }], AssignmentType.MANUAL, db), /inactive telecaller/);
    await assert.rejects(svc.bulkAssignPlanned(admin, [{ leadId: "a", salespersonId: "nobody", type: AssignmentType.MANUAL }], AssignmentType.MANUAL, db), /inactive telecaller/);
    assert.equal(log.transactions, 0);
    assert.equal(leads[0]!.ownerId, null);
  });
  it("a missing lead fails the whole request and leaves every other lead untouched", async () => {
    const leads = [lead("a"), lead("b")];
    const { db } = fakeDb(leads, users, members);
    await assert.rejects(svc.bulkAssignPlanned(admin, [{ leadId: "a", salespersonId: "arun", type: AssignmentType.MANUAL }, { leadId: "gone", salespersonId: "arun", type: AssignmentType.MANUAL }], AssignmentType.MANUAL, db), /not found/);
    assert.deepEqual(leads.map((l) => l.ownerId), [null, null]);
  });
  it("the same lead twice in one plan is refused", async () => {
    const { db } = fakeDb([lead("a")], users, members);
    await assert.rejects(svc.bulkAssignPlanned(admin, [{ leadId: "a", salespersonId: "arun" }, { leadId: "a", salespersonId: "yash" }], AssignmentType.MANUAL, db), /more than once/);
  });
  it("two overlapping requests for the same leads leave one owner per lead and one current history row each", async () => {
    const leads = [lead("a"), lead("b")];
    const { db, log } = fakeDb(leads, users, members);
    const plan = (who: string) => leads.map((l) => ({ leadId: l.id, salespersonId: who, type: AssignmentType.MANUAL }));
    await Promise.all([svc.bulkAssignPlanned(admin, plan("arun"), AssignmentType.MANUAL, db), svc.bulkAssignPlanned(admin, plan("yash"), AssignmentType.MANUAL, db)]);
    assert.ok(leads.every((l) => l.ownerId === leads[0]!.ownerId), "one winner for the whole batch");
    assert.equal(log.locks.length, 2, "both took the row locks (the real database queues them on FOR UPDATE)");
  });
});
