// The admin screen's backend for the automatic telecaller pool: save / read the configuration, and the whole path a NEW abandoned lead takes through the shared entry point (autoAssignAbandonedLead).
// Committed rows on the isolated database only (guarded launcher); everything it creates is removed.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { Role, UserStatus } from "../../../generated/prisma/enums.js";
import LeadService from "../lead/lead.service.js";
import { getPoolConfig, setPoolConfig } from "./abandonment.pool.service.js";
import { validateSetPoolConfig } from "./abandonment.auto-assign.validators.js";

const uid = () => randomUUID().slice(0, 8);
const made = { users: [] as string[], leads: [] as string[] };
before(async () => {
  const [{ db }] = await prisma.$queryRawUnsafe<{ db: string }[]>("select current_database()::text as db");
  if (db !== "crm_iso") throw new Error(`GUARD: these tests only run against crm_iso (got ${db})`);
  assert.equal(await prisma.abandonedPoolState.count(), 0, "isolated database must not already have a pool configured");
});
after(async () => {
  await prisma.leadAssignment.deleteMany({ where: { leadId: { in: made.leads } } });
  await prisma.activity.deleteMany({ where: { leadId: { in: made.leads } } });
  await prisma.abandonment.deleteMany({ where: { leadId: { in: made.leads } } });
  await prisma.lead.deleteMany({ where: { id: { in: made.leads } } });
  await prisma.abandonedPoolMember.deleteMany({});
  await prisma.abandonedPoolState.deleteMany({});
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

const admin = async () => {
  const u = await prisma.user.create({ data: { name: "Admin", username: `adm-${uid()}`, role: Role.ADMIN } });
  made.users.push(u.id);
  return { id: u.id, role: Role.ADMIN };
};
const telecaller = async (name: string, status: UserStatus = UserStatus.ACTIVE) => {
  const u = await prisma.user.create({ data: { name, username: `tc-${uid()}`, role: Role.SALESPERSON, status } });
  made.users.push(u.id);
  return u;
};
const newLead = async (ownerId?: string) => {
  const l = await prisma.lead.create({ data: { leadNumber: `L-${uid()}`, firstName: "Cart", ...(ownerId ? { ownerId } : {}) } });
  await prisma.abandonment.create({ data: { leadId: l.id, type: "CHECKOUT", detectedAt: new Date() } });
  made.leads.push(l.id);
  return l.id;
};
// What the webhook / CSV import / sweep do for a new abandoned lead: one transaction, the shared entry point.
const arrive = (leadService: LeadService, id: string) => prisma.$transaction(async (tx) => leadService.autoAssignAbandonedLead(tx, await tx.lead.findUniqueOrThrow({ where: { id } })), { timeout: 30_000, maxWait: 30_000 });
const ownerOf = async (id: string) => (await prisma.lead.findUniqueOrThrow({ where: { id } })).ownerId;

describe("pool configuration (admin screen) + the shared ingestion entry point", () => {
  it("validator: userIds must be uuids; permissions: only an admin may save", async () => {
    assert.ok(validateSetPoolConfig({ enabled: true, userIds: ["nope"] }).error);
    assert.ok(!validateSetPoolConfig({ enabled: false }).error);
    const t = await telecaller("T");
    await assert.rejects(() => setPoolConfig({ id: t.id, role: Role.MANAGER }, { enabled: true, userIds: [t.id] }), /Only an admin/);
    await assert.rejects(() => setPoolConfig({ id: t.id, role: Role.SALESPERSON }, { enabled: true, userIds: [t.id] }), /Only an admin/);
    assert.equal((await getPoolConfig()).enabled, false);
  });

  it("saving validates members, needs one to turn on, and never touches existing leads; the configuration persists for a fresh read", async () => {
    const a = await admin();
    const [t1, t2, t3] = [await telecaller("Aayush"), await telecaller("Arun"), await telecaller("Aryan")];
    const gone = await telecaller("Left", UserStatus.INACTIVE);
    const mgr = await prisma.user.create({ data: { name: "Mgr", username: `mg-${uid()}`, role: Role.MANAGER } });
    made.users.push(mgr.id);
    const existingUnassigned = await newLead();
    const existingOwned = await newLead(t1.id);

    await assert.rejects(() => setPoolConfig(a, { enabled: true, userIds: [] }), /at least one telecaller/);
    await assert.rejects(() => setPoolConfig(a, { enabled: true }), /at least one telecaller/);
    await assert.rejects(() => setPoolConfig(a, { enabled: true, userIds: [gone.id] }), /active telecallers/);
    await assert.rejects(() => setPoolConfig(a, { enabled: true, userIds: [mgr.id] }), /active telecallers/);
    assert.equal(await prisma.abandonedPoolMember.count(), 0, "a rejected save changes nothing");

    const saved = await setPoolConfig(a, { enabled: true, userIds: [t1.id, t2.id, t3.id] });
    assert.equal(saved.enabled, true);
    assert.deepEqual(saved.members.map((m) => m.name), ["Aayush", "Arun", "Aryan"]);
    assert.equal(saved.nextUserId, t1.id);
    assert.equal(await ownerOf(existingUnassigned), null, "saving does not assign existing leads");
    assert.equal(await ownerOf(existingOwned), t1.id);

    const reread = await getPoolConfig(); // a different process / after a restart reads the database, not memory
    assert.deepEqual(reread.members.map((m) => m.userId), [t1.id, t2.id, t3.id]);
    assert.equal(reread.enabled, true);
  });

  it("new arrivals rotate Aayush -> Arun -> Aryan -> Aayush ..., sequentially, with history + activity; a restart (fresh service) continues the rotation", async () => {
    const [t1, t2, t3] = (await getPoolConfig()).members.map((m) => m.userId);
    const owners: (string | null)[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await newLead();
      ids.push(id);
      await arrive(new LeadService(), id); // a new service instance each time: nothing is kept in memory
      owners.push(await ownerOf(id));
    }
    assert.deepEqual(owners, [t1, t2, t3, t1]);
    const history = await prisma.leadAssignment.findMany({ where: { leadId: ids[1]! } });
    assert.equal(history.length, 1);
    assert.equal(history[0]!.userId, t2);
    assert.equal(history[0]!.isCurrent, true);
    assert.equal(history[0]!.assignmentType, "ROUND_ROBIN");
    assert.equal(history[0]!.assignedById, null, "system-assigned");
    assert.ok((await prisma.activity.count({ where: { leadId: ids[1]! } })) >= 1, "an activity record is written");
    // the same lead delivered again (webhook retry) is not assigned twice
    await arrive(new LeadService(), ids[1]!);
    assert.equal(await prisma.leadAssignment.count({ where: { leadId: ids[1]! } }), 1);
  });

  it("concurrent arrivals: 9 leads at once spread 3 / 3 / 3, none doubled or skipped", async () => {
    const members = (await getPoolConfig()).members.map((m) => m.userId);
    const ids = await Promise.all(Array.from({ length: 9 }, () => newLead()));
    const s = new LeadService();
    await Promise.all(ids.map((id) => arrive(s, id)));
    const per = new Map<string, number>();
    for (const id of ids) per.set((await ownerOf(id))!, (per.get((await ownerOf(id))!) ?? 0) + 1);
    assert.deepEqual(members.map((m) => per.get(m) ?? 0), [3, 3, 3]);
    assert.equal(await prisma.leadAssignment.count({ where: { leadId: { in: ids } } }), 9);
  });

  it("a manual owner is never overwritten, an inactive telecaller is skipped, nobody eligible leaves the lead unassigned, switching off stops it", async () => {
    const a = await admin();
    const cfg = await getPoolConfig();
    const [t1, t2, t3] = cfg.members.map((m) => m.userId);
    const manual = await newLead(t3);
    await arrive(new LeadService(), manual);
    assert.equal(await ownerOf(manual), t3, "existing manual assignment kept");

    await prisma.user.update({ where: { id: t2! }, data: { status: UserStatus.INACTIVE } });
    const owners = new Set<string | null>();
    for (let i = 0; i < 4; i++) {
      const id = await newLead();
      await arrive(new LeadService(), id);
      owners.add(await ownerOf(id));
    }
    assert.ok(!owners.has(t2!), "the inactive telecaller receives nothing");
    assert.deepEqual([...owners].sort(), [t1, t3].sort());

    await prisma.user.updateMany({ where: { id: { in: [t1!, t3!] } }, data: { status: UserStatus.INACTIVE } });
    const none = await newLead();
    await arrive(new LeadService(), none);
    assert.equal(await ownerOf(none), null, "no eligible telecaller: left unassigned");

    await prisma.user.updateMany({ where: { id: { in: [t1!, t2!, t3!] } }, data: { status: UserStatus.ACTIVE } });
    await setPoolConfig(a, { enabled: false });
    const off = await newLead();
    await arrive(new LeadService(), off);
    assert.equal(await ownerOf(off), null, "disabled: nothing is assigned");
    assert.equal((await getPoolConfig()).members.length, 3, "switching off keeps the selection");
  });
});
