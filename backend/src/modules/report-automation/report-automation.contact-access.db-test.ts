// Customer Message contact selection and "previously messaged" contacts, per role, on the ISOLATED test database only. Real routers (with the module guard) over HTTP; messages go through a FAKE sender.
// Admin sees everyone; a Manager sees and adds only their own team (an existing Manager and a Manager created afterwards behave the same); nobody sees another team's contacts.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import { signToken } from "../../lib/jwt.js";
import { moduleAccessGuard } from "../../lib/userModuleAccess.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import reportRouter from "./report-automation.routes.js";
import { ReviewedCustomerMessageService } from "./report-automation.customer-message.test-helpers.js";

const tag = `ca${randomUUID().slice(0, 6)}`;
const n = (i: number) => `+9198766${String(i).padStart(5, "0")}`; // +91 98766 0000i  (valid Indian mobile)
const PHONES = { a1: n(1), a2: n(2), b1: n(3), admin1: n(4), shared: n(5), new1: n(6), typed: n(7) };
type U = { id: string; username: string; role: Role; name: string };
const made = { users: [] as string[], groups: [] as string[], leads: [] as string[] };
let admin: U, managerA: U, managerB: U, repA: U, hr: U, recruiter: U;
let leadA1 = "", leadA2 = "", leadB1 = "", leadAdmin1 = "", templateId = "";
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let base = "";
const sent: string[] = [];

const mkUser = async (name: string, role: Role, extra: Record<string, unknown> = {}) => {
  const u = await prisma.user.create({ data: { name: `${name} ${tag}`, username: `${name.toLowerCase()}-${tag}`, role, ...extra } as never });
  made.users.push(u.id);
  return u as unknown as U;
};
const mkGroup = async (manager: U, label: string) => {
  const g = await prisma.group.create({ data: { name: `${tag}-${label}`, managerId: manager.id }, select: { id: true } });
  made.groups.push(g.id);
  return g.id;
};
const mkLead = async (first: string, phone: string, groupId: string | null) => {
  const l = await prisma.lead.create({ data: { leadNumber: `${tag}-${first}`, firstName: first, lastName: tag, mobile: phone, normalizedMobile: phone, ...(groupId ? { groupId } : {}) }, select: { id: true } });
  made.leads.push(l.id);
  return l.id;
};
const actor = (u: U) => ({ id: u.id, username: u.username, role: u.role });
const service = () => new ReviewedCustomerMessageService({ now: () => new Date(), sender: async (i) => { sent.push(i.to); return { providerMessageId: `wamid.${randomUUID()}` }; } });
const values = { customer_name: "Asha" };
/** One real Customer Message batch (fake sender) from `as` to these leads. */
const message = (as: U, leadIds: string[]) => service().create(actor(as), { templateId, values, leadIds, idempotencyKey: `${tag}-${randomUUID()}` });

before(async () => {
  admin = await mkUser("Admin", Role.ADMIN);
  managerA = await mkUser("ManagerA", Role.MANAGER);
  managerB = await mkUser("ManagerB", Role.MANAGER);
  repA = await mkUser("RepA", Role.SALESPERSON, { reportingManagerId: managerA.id });
  hr = await mkUser("Hr", Role.HR);
  recruiter = await mkUser("Recruiter", Role.RECRUITER);
  const groupA = await mkGroup(managerA, "A");
  const groupB = await mkGroup(managerB, "B");
  leadA1 = await mkLead("Asha", PHONES.a1, groupA);
  leadA2 = await mkLead("Anil", PHONES.a2, groupA);
  leadB1 = await mkLead("Bharat", PHONES.b1, groupB);
  leadAdmin1 = await mkLead("Unassigned", PHONES.admin1, null); // an Admin-added contact belongs to no team
  const body = "Hello {{customer_name}}, your order ships soon.";
  templateId = (await prisma.whatsAppTemplate.create({ data: { name: `${tag}_greeting`, provider: "META", language: "en", category: "MARKETING", body, variables: ["customer_name"], status: "APPROVED", components: { providerStructure: { version: 1, components: [{ type: "BODY", text: body }] } } } as never })).id;
  // history: the Admin messages A1 (team A) and the unassigned contact; Manager B messages B1; Manager A messages A1 again (a repeat) and A2
  await message(admin, [leadA1, leadAdmin1]);
  await message(managerB, [leadB1]);
  await message(managerA, [leadA1, leadA2]);

  const app = express();
  app.use(express.json());
  app.use("/api", moduleAccessGuard);
  app.use("/api/report-automation", reportRouter);
  app.use(errorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/report-automation/customer-messages`;
});

after(async () => {
  server?.close();
  const batches = (await prisma.customerMessageBatch.findMany({ where: { createdById: { in: made.users } }, select: { id: true } })).map((b) => b.id);
  await prisma.customerMessageRecipient.deleteMany({ where: { batchId: { in: batches } } });
  await prisma.customerMessageBatch.deleteMany({ where: { id: { in: batches } } });
  await prisma.whatsAppTemplate.deleteMany({ where: { id: templateId } });
  await prisma.leadSegment.deleteMany({ where: { leadId: { in: made.leads } } });
  await prisma.activity.deleteMany({ where: { leadId: { in: made.leads } } });
  const extra = (await prisma.lead.findMany({ where: { OR: [{ groupId: { in: made.groups } }, { assignedManagerId: { in: made.users } }, { normalizedMobile: { in: [...Object.values(PHONES), n(20), n(21), n(40)] } }] }, select: { id: true } })).map((l) => l.id);
  await prisma.leadSegment.deleteMany({ where: { leadId: { in: extra } } });
  await prisma.activity.deleteMany({ where: { leadId: { in: extra } } });
  await prisma.lead.deleteMany({ where: { id: { in: [...made.leads, ...extra] } } });
  await prisma.group.deleteMany({ where: { id: { in: made.groups } } });
  await prisma.user.updateMany({ where: { id: { in: made.users } }, data: { reportingManagerId: null } });
  await prisma.user.deleteMany({ where: { id: { in: made.users } } });
  await prisma.$disconnect();
});

async function call(method: string, path: string, as: U, body?: unknown, username?: string) {
  const token = signToken({ sub: as.id, role: as.role, username: username ?? as.username });
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}
const previous = async (as: U, search = "", username?: string) => (await call("GET", `/previous-contacts?search=${encodeURIComponent(search)}`, as, undefined, username)).json.data as { id: string; name: string; phone: string }[];
const phonesOf = (rows: { phone: string }[]) => rows.map((r) => r.phone).sort();

describe("previously messaged contacts", () => {
  it("Admin: everyone who was messaged, once each (the repeat to the first contact is not listed twice)", async () => {
    const rows = await previous(admin, tag);
    assert.deepEqual(phonesOf(rows), [PHONES.a1, PHONES.a2, PHONES.b1, PHONES.admin1].sort());
    assert.equal(new Set(rows.map((r) => r.phone)).size, rows.length);
  });

  it("existing Manager: only their own team's contacts, whoever sent the message (the Admin's message to their lead counts; another team's and unassigned ones never appear)", async () => {
    for (const username of ["aditya_awl", undefined]) {
      const a = await previous(managerA, tag, username);
      assert.deepEqual(phonesOf(a), [PHONES.a1, PHONES.a2].sort());
      assert.equal(a.filter((r) => r.phone === PHONES.a1).length, 1, "messaged twice (Admin, then the Manager) but listed once");
      assert.deepEqual(phonesOf(await previous(managerB, tag, username)), [PHONES.b1], "the other Manager sees only theirs");
    }
    const probe = await call("GET", `/previous-contacts?search=${PHONES.b1.slice(-8)}`, managerA);
    assert.equal(probe.status, 200);
    assert.ok(!probe.text.includes(PHONES.b1) && !probe.text.includes("Bharat"), "searching for another team's number finds nothing");
  });

  it("a newly created Manager gets their own team's history straight away (it follows the team, not the account)", async () => {
    const fresh = await mkUser("ManagerNew", Role.MANAGER);
    assert.deepEqual(await previous(fresh, tag), [], "no team yet: nothing");
    const group = await mkGroup(fresh, "New");
    const earlier = await mkLead("Earlier", PHONES.new1, group);
    await message(admin, [earlier]); // messaged by the Admin BEFORE this Manager's team had the contact in view
    const rows = await previous(fresh, tag);
    assert.deepEqual(phonesOf(rows), [PHONES.new1]);
    assert.deepEqual(phonesOf(await previous(managerA, tag)), [PHONES.a1, PHONES.a2].sort(), "other Managers do not gain it");
    // and the fresh Manager can message them again
    await message(fresh, [earlier]);
    assert.equal((await previous(fresh, tag)).length, 1, "still one entry after a second message");
  });

  it("the same number on two leads of one team is one entry; a failed message does not count as messaged", async () => {
    const group = (await prisma.lead.findUniqueOrThrow({ where: { id: leadA1 }, select: { groupId: true } })).groupId!;
    const twin = await mkLead("Twin", PHONES.a1, group);
    await message(managerA, [twin]);
    assert.equal((await previous(managerA, tag)).filter((r) => r.phone === PHONES.a1).length, 1);
    const failedLead = await mkLead("Failed", PHONES.typed, group);
    const failing = new ReviewedCustomerMessageService({ now: () => new Date(), sender: async () => { throw new Error("blocked in test"); } });
    await failing.create(actor(managerA), { templateId, values, leadIds: [failedLead], idempotencyKey: `${tag}-${randomUUID()}` }).catch(() => undefined);
    assert.ok(!phonesOf(await previous(managerA, tag)).includes(PHONES.typed));
  });

  it("Salesperson, HR and Recruiter are refused on every contact route", async () => {
    for (const as of [repA, hr, recruiter]) {
      for (const [method, path, body] of [["GET", "/previous-contacts", undefined], ["GET", "/saved-contacts", undefined], ["GET", "/contacts?search=a", undefined], ["POST", "/saved-contacts", { name: "X", phone: PHONES.typed }], ["POST", "/saved-contacts/existing", { leadId: leadA1 }]] as const) {
        assert.equal((await call(method, path, as, body)).status, 403, `${as.role} ${method} ${path}`);
      }
    }
  });
});

describe("adding and selecting contacts", () => {
  it("Admin can still add a contact (it belongs to no team); a Manager cannot see it", async () => {
    const ADMIN_ADDED = n(40);
    const r = await call("POST", "/saved-contacts", admin, { name: `Walk In ${tag}`, phone: ADMIN_ADDED });
    assert.equal(r.status, 201, r.text);
    assert.equal((await call("GET", `/saved-contacts?search=${tag}`, admin)).json.data.contacts.some((c: { phone: string }) => c.phone === ADMIN_ADDED), true);
    assert.ok(!(await call("GET", `/saved-contacts?search=${tag}`, managerA)).text.includes(ADMIN_ADDED), "an unassigned Admin contact is outside every team");
  });

  it("a Manager adds a contact to THEIR team: they can see, search, save and message it; the other Manager and the Admin's team view do not mix", async () => {
    const phone = n(20);
    for (const username of ["aditya_awl", undefined]) {
      const p = username ? n(21) : phone;
      const r = await call("POST", "/saved-contacts", managerA, { name: `Mgr Added ${tag}`, phone: p }, username);
      assert.equal(r.status, 201, r.text);
      const id = r.json.data.contact.id as string;
      const lead = await prisma.lead.findUniqueOrThrow({ where: { id }, select: { groupId: true, assignedManagerId: true } });
      assert.equal(lead.assignedManagerId, managerA.id);
      assert.ok(lead.groupId && made.groups.includes(lead.groupId), "inside their own group");
      assert.ok((await call("GET", `/saved-contacts?search=${tag}`, managerA, undefined, username)).json.data.contacts.some((c: { id: string }) => c.id === id), "in their saved list");
      assert.ok((await call("GET", `/contacts?search=${p.slice(-6)}`, managerA, undefined, username)).json.data.some((c: { id: string }) => c.id === id), "in their CRM search");
      assert.ok(!(await call("GET", `/saved-contacts?search=${tag}`, managerB, undefined, username)).text.includes(p), "the other Manager does not see it");
      const batch = await message(managerA, [id]);
      assert.ok(batch.recipients.some((x) => x.phone === p));
      assert.ok((await previous(managerA, tag, username)).some((x) => x.id === id), "and it now shows as previously messaged");
    }
  });

  it("a Manager adding a number that already belongs to another team is refused without revealing whose it is; their own team's number is just saved (no duplicate)", async () => {
    const other = await call("POST", "/saved-contacts", managerA, { name: "Anyone", phone: PHONES.b1 });
    assert.equal(other.status, 403, other.text);
    assert.ok(!other.text.includes("Bharat") && !other.text.includes(PHONES.b1.slice(-5)), "no name or number of the other team's contact");
    const unassigned = await call("POST", "/saved-contacts", managerA, { name: "Anyone", phone: PHONES.admin1 });
    assert.equal(unassigned.status, 403, "an unassigned CRM contact is outside their team too");
    const before = await prisma.lead.count({ where: { normalizedMobile: PHONES.a2 } });
    const mine = await call("POST", "/saved-contacts", managerA, { name: "Renamed?", phone: PHONES.a2 });
    assert.equal(mine.status, 200, mine.text);
    assert.equal(mine.json.data.outcome, "SAVED_EXISTING");
    assert.equal(mine.json.data.contact.id, leadA2);
    assert.equal(await prisma.lead.count({ where: { normalizedMobile: PHONES.a2 } }), before, "no second record");
    assert.equal((await call("POST", "/saved-contacts", managerA, { name: "Again", phone: PHONES.a2 })).status, 409, "saving the same number twice is refused");
  });

  it("a Manager can save an existing team contact, but not another team's lead (by id); removing from the shared list stays Admin only", async () => {
    assert.equal((await call("POST", "/saved-contacts/existing", managerA, { leadId: leadA1 })).status, 200);
    assert.equal((await call("POST", "/saved-contacts/existing", managerA, { leadId: leadB1 })).status, 404);
    assert.equal((await call("POST", "/saved-contacts/existing", managerA, { leadId: leadAdmin1 })).status, 404);
    assert.equal((await call("DELETE", `/saved-contacts/${leadA1}`, managerA)).status, 403);
    assert.equal((await call("DELETE", `/saved-contacts/${leadA1}`, admin)).status, 200);
  });

  it("a Manager who runs no group cannot add a contact (it would belong to nobody they can see)", async () => {
    const lone = await mkUser("ManagerLone", Role.MANAGER);
    const r = await call("POST", "/saved-contacts", lone, { name: "Nobody", phone: n(30) });
    assert.equal(r.status, 400, r.text);
    assert.match(r.json.message, /do not run a group/);
    assert.equal(await prisma.lead.count({ where: { normalizedMobile: n(30) } }), 0);
  });

  it("direct API: a Manager cannot message another team's lead, an unassigned contact or a typed outside number, even by id", async () => {
    const preview = await call("POST", "/preview", managerA, { templateId, values });
    assert.equal(preview.status, 200, preview.text);
    const before = sent.length;
    for (const leadIds of [[leadB1], [leadAdmin1], [leadA1, leadB1]]) {
      const r = await call("POST", "", managerA, { templateId, values, leadIds, idempotencyKey: `${tag}-${randomUUID()}`, reviewToken: preview.json.data.reviewToken });
      assert.equal(r.status, 403, r.text);
      assert.match(r.json.message, /not available to you/);
    }
    assert.equal(sent.length, before, "nothing reached the sender");
  });
});
