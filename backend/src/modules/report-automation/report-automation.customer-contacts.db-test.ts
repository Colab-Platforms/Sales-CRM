// SAVED CONTACTS for Customer Message: add, validate, normalise, one record per number, Admin / Manager scope, the daily report list (read only), and sending to saved contacts.
// Real services + schema on the isolated database (one rolled-back transaction per test, except the concurrency test which commits and cleans up). Meta is a fake: nothing is sent.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { CustomerContactService, normalizeContactPhone, SAVED_CONTACTS_SEGMENT_ID } from "./report-automation.customer-contacts.service.js";
import { type CustomerSendInput } from "./report-automation.customer-message.service.js";
import { ReviewedCustomerMessageService } from "./report-automation.customer-message.test-helpers.js";

class Rollback extends Error {}
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 120_000, maxWait: 30_000 });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}
after(() => prisma.$disconnect());

// numbers unlikely to exist already
const base = 7000000000 + Math.floor(Math.random() * 90_000_000);
const local = (n: number) => String(base + n);
const e164 = (n: number) => `+91${local(n)}`;

async function harness(tx: Prisma.TransactionClient) {
  const u = (name: string, role: Role, extra: object = {}) => tx.user.create({ data: { name, username: `ct-${name}-${randomUUID()}`, role, ...extra } });
  const admin = await u("admin", Role.ADMIN);
  const manager = await u("manager", Role.MANAGER);
  const other = await u("other", Role.MANAGER);
  const rep = await u("rep", Role.SALESPERSON, { reportingManagerId: manager.id });
  const group = await tx.group.create({ data: { name: `ct-${randomUUID().slice(0, 8)}`, managerId: manager.id } });
  await tx.groupMember.create({ data: { groupId: group.id, userId: rep.id, joinedAt: new Date() } });
  const actor = (x: { id: string; role: Role; username: string }) => ({ id: x.id, role: x.role, username: x.username });
  let n = 0;
  const lead = (mobile: string, normalizedMobile: string, first: string, ownerId: string | null = null) => tx.lead.create({ data: { leadNumber: `CT-${randomUUID().slice(0, 12)}-${++n}`, firstName: first, mobile, normalizedMobile, ownerId }, select: { id: true } });
  const sent: CustomerSendInput[] = [];
  const contacts = new CustomerContactService({ db: tx });
  const messages = new ReviewedCustomerMessageService({ db: tx, sender: async (i) => { sent.push(i); return { providerMessageId: `wamid.${randomUUID()}` }; } });
  const leadCount = (phone: string) => tx.lead.count({ where: { OR: [{ normalizedMobile: { in: [phone, phone.slice(1), phone.slice(3), `0${phone.slice(3)}`] } }, { mobile: { in: [phone, phone.slice(1), phone.slice(3), `0${phone.slice(3)}`] } }] } });
  const template = () => tx.whatsAppTemplate.create({ data: { name: `ct_${randomUUID().slice(0, 8)}`, provider: "META", language: "en", body: "Hello, your order {{order_number}} is ready for pickup today.", variables: ["order_number"], status: "APPROVED", components: { providerStructure: { version: 1, components: [{ type: "BODY", text: "Hello, your order {{order_number}} is ready for pickup today." }] } } } });
  return { A: actor(admin), M: actor(manager), O: actor(other), S: actor(rep), rep, lead, contacts, messages, sent, leadCount, template };
}

describe("saved contacts: phone validation and normalisation", () => {
  it("normalises to the +country form Meta is given and rejects anything else with a reason", () => {
    for (const [input, phone] of [["9876543210", "+919876543210"], ["+91 98765-43210", "+919876543210"], ["(+91) 98765 43210", null], ["919876543210", "+919876543210"], ["09876543210", "+919876543210"], ["+44 7911 123456", "+447911123456"]] as const) {
      const r = normalizeContactPhone(input);
      if (phone) assert.deepEqual(r, { phone }, input);
      else assert.ok("error" in r, `${input} must be rejected`);
    }
    for (const bad of ["", "   ", "abc9876543210", "98765x3210", "12345", "+91 1234567890", "+91987654321", "+9198765432100", "++919876543210", "9876543210 ext 2"]) assert.ok("error" in normalizeContactPhone(bad), `"${bad}" must be rejected`);
  });
});

describe("saved contacts: add, display, no duplicates", () => {
  it("an Admin adds a contact: one CRM lead with the normalised number, listed with name and number, searchable", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const r = await h.contacts.add(h.A, { name: "  Asha   Rao Kumar ", phone: `${local(1).slice(0, 5)} ${local(1).slice(5)}` });
      assert.equal(r.outcome, "CREATED");
      assert.deepEqual(r.contact, { id: r.contact.id, name: "Asha Rao Kumar", phone: e164(1) });
      const lead = await tx.lead.findUniqueOrThrow({ where: { id: r.contact.id }, include: { segments: true, activities: true } });
      assert.deepEqual([lead.firstName, lead.lastName, lead.mobile, lead.normalizedMobile, lead.ownerId], ["Asha", "Rao Kumar", e164(1), e164(1), null]);
      assert.deepEqual(lead.segments.map((s) => s.segmentId), [SAVED_CONTACTS_SEGMENT_ID]);
      assert.equal(lead.activities[0]!.type, "LEAD_CREATED");
      const list = await h.contacts.list(h.A);
      assert.ok(list.contacts.some((c) => c.id === r.contact.id && c.name === "Asha Rao Kumar" && c.phone === e164(1)));
      assert.deepEqual((await h.contacts.list(h.A, "asha rao".split(" ")[0]!)).contacts.filter((c) => c.id === r.contact.id).length, 1);
      assert.equal((await h.contacts.list(h.A, local(1).slice(3))).contacts.filter((c) => c.id === r.contact.id).length, 1, "search by digits");
      assert.equal((await h.contacts.list(h.A, "zzz-nobody")).contacts.length, 0);
    });
  });

  it("refuses a second add of the same number in any format, and invalid input", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      await h.contacts.add(h.A, { name: "Asha", phone: local(2) });
      for (const phone of [local(2), e164(2), `91${local(2)}`, `0${local(2)}`, `+91 ${local(2).slice(0, 5)}-${local(2).slice(5)}`]) {
        await assert.rejects(() => h.contacts.add(h.A, { name: "Someone Else", phone }), (e: any) => e.statusCode === 409 && /already a saved contact: Asha/.test(e.message), phone);
      }
      assert.equal(await h.leadCount(e164(2)), 1);
      await assert.rejects(() => h.contacts.add(h.A, { name: "  ", phone: local(3) }), /name/);
      await assert.rejects(() => h.contacts.add(h.A, { name: "x".repeat(101), phone: local(3) }), /at most 100/);
      await assert.rejects(() => h.contacts.add(h.A, { name: "Bad", phone: "12345" }), (e: any) => e.statusCode === 400);
      assert.equal(await h.leadCount(e164(3)), 0, "nothing was created for rejected input");
    });
  });

  it("a number already in the CRM (even in an old stored format) is saved without a second record and keeps its name", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const legacy = await h.lead(local(4), local(4), "Existing"); // old rows: bare 10 digits
      const r = await h.contacts.add(h.A, { name: "Typed Name", phone: e164(4) });
      assert.equal(r.outcome, "SAVED_EXISTING");
      assert.equal(r.contact.id, legacy.id);
      assert.equal(r.contact.name, "Existing", "the CRM name is not overwritten");
      assert.equal(await h.leadCount(e164(4)), 1, "no duplicate record");
      await assert.rejects(() => h.contacts.add(h.A, { name: "Again", phone: local(4) }), /already a saved contact: Existing/);
    });
  });

  it("selecting an existing CRM contact and saving it creates no record; saving twice is harmless; a second lead with the same number cannot also be saved", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const a = await h.lead(e164(5), e164(5), "First");
      const twin = await h.lead(e164(5), e164(5), "Twin");
      const before = await tx.lead.count();
      assert.equal((await h.contacts.saveExisting(h.A, a.id)).alreadySaved, false);
      assert.equal((await h.contacts.saveExisting(h.A, a.id)).alreadySaved, true);
      await assert.rejects(() => h.contacts.saveExisting(h.A, twin.id), /already a saved contact: First/);
      assert.equal(await tx.lead.count(), before);
      await assert.rejects(() => h.contacts.saveExisting(h.A, randomUUID()), /not found/);
    });
  });

  it("removing takes a contact off the list only; the CRM record stays. Renaming the segment loses nothing", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const r = await h.contacts.add(h.A, { name: "Keep Me", phone: local(6) });
      await tx.segment.update({ where: { id: SAVED_CONTACTS_SEGMENT_ID }, data: { name: "Renamed by an admin", nameKey: `renamed by an admin ${randomUUID()}` } });
      assert.ok((await h.contacts.list(h.A)).contacts.some((c) => c.id === r.contact.id), "found by its fixed id");
      await h.contacts.remove(h.A, r.contact.id);
      assert.ok(!(await h.contacts.list(h.A)).contacts.some((c) => c.id === r.contact.id));
      assert.ok(await tx.lead.findUnique({ where: { id: r.contact.id } }), "the lead is still there");
      await assert.rejects(() => h.contacts.remove(h.A, r.contact.id), /not on the saved list/);
    });
  });
});

describe("saved contacts: Admin and Manager access", () => {
  it("a Manager may save their own team's contacts but not remove; the other roles add, save and remove nothing; a Manager sees only saved contacts in their team's scope", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const teamLead = await h.lead(e164(7), e164(7), "TeamMember", h.rep.id);
      const outside = await h.contacts.add(h.A, { name: "Unassigned Person", phone: local(8) });
      await h.contacts.saveExisting(h.A, teamLead.id);
      for (const who of [h.S]) {
        await assert.rejects(() => h.contacts.add(who, { name: "N", phone: local(9) }), (e: any) => e.statusCode === 403);
        await assert.rejects(() => h.contacts.saveExisting(who, teamLead.id), (e: any) => e.statusCode === 403);
        await assert.rejects(() => h.contacts.remove(who, teamLead.id), (e: any) => e.statusCode === 403);
      }
      // a Manager: removing from the shared list stays Admin only; saving a lead of their own team is allowed (it is already saved here), another team's is not found (adding is covered in the contact-access tests)
      await assert.rejects(() => h.contacts.remove(h.M, teamLead.id), (e: any) => e.statusCode === 403);
      assert.equal((await h.contacts.saveExisting(h.M, teamLead.id)).alreadySaved, true);
      await assert.rejects(() => h.contacts.saveExisting(h.O, teamLead.id), (e: any) => e.statusCode === 404);
      assert.equal(await h.leadCount(e164(9)), 0);
      assert.deepEqual((await h.contacts.list(h.M)).contacts.map((c) => c.id), [teamLead.id], "the team's contact only");
      assert.deepEqual((await h.contacts.list(h.O)).contacts, [], "another manager sees none");
      const adminSees = (await h.contacts.list(h.A)).contacts.map((c) => c.id);
      assert.ok(adminSees.includes(teamLead.id) && adminSees.includes(outside.contact.id));
    });
  });
});

describe("saved contacts: the daily report list is read only and private to its owner", () => {
  it("shows the caller's own report recipients, never another user's, and changes nothing in the daily report", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const mine = await tx.reportAutomation.create({ data: { ownerId: h.M.id, recipients: { create: [{ name: "Boss", phone: e164(10), position: 0 }, { phone: e164(11), position: 1, enabled: false }] } } as never, include: { recipients: true } });
      await tx.reportAutomation.create({ data: { ownerId: h.A.id, recipients: { create: [{ name: "Admin Only", phone: e164(12) }] } } as never });
      const before = await tx.reportRecipient.findMany({ where: { automationId: (mine as any).id }, orderBy: { phone: "asc" } });
      const listed = (await h.contacts.list(h.M)).reportRecipients;
      assert.deepEqual(listed.map((r) => [r.name, r.phone, r.dailyReportEnabled]), [["Boss", e164(10), true], [e164(11), e164(11), false]]);
      assert.ok(!listed.some((r) => r.phone === e164(12)));
      assert.deepEqual((await h.contacts.list(h.M, "boss")).reportRecipients.map((r) => r.phone), [e164(10)]);
      await h.contacts.add(h.A, { name: "New", phone: local(13) });
      assert.deepEqual(await tx.reportRecipient.findMany({ where: { automationId: (mine as any).id }, orderBy: { phone: "asc" } }), before, "adding contacts never touches the report list");
      assert.equal(await tx.reportRecipient.count({ where: { phone: e164(13) } }), 0, "a new contact does NOT start receiving the daily report");
    });
  });
});

describe("saved contacts: sending Customer Messages", () => {
  it("sends to several saved contacts and report-list people, one message per number, and refuses ones outside the sender's scope", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const a = await h.contacts.add(h.A, { name: "One", phone: local(20) });
      const b = await h.contacts.add(h.A, { name: "Two", phone: local(21) });
      const auto = await tx.reportAutomation.create({ data: { ownerId: h.A.id, recipients: { create: [{ name: "Report Person", phone: e164(22), position: 0 }, { name: "Same As One", phone: e164(20), position: 1 }] } } as never, include: { recipients: true } });
      const ids = (auto as any).recipients.map((r: { id: string }) => r.id) as string[];
      const batch = await h.messages.create(h.A, { templateId: t.id, values: { order_number: "A1" }, leadIds: [a.contact.id, b.contact.id], reportRecipientIds: ids, idempotencyKey: `k-${randomUUID()}` });
      assert.deepEqual(batch.recipients.map((r) => r.phone).sort(), [e164(20), e164(21), e164(22)], "the number picked twice is sent once");
      assert.equal(batch.recipients.find((r) => r.phone === e164(20))!.leadId, a.contact.id, "the CRM contact is the one kept");
      assert.equal(batch.recipients.find((r) => r.phone === e164(22))!.leadId, null);
      assert.equal(h.sent.length, 3);
      const onlyReport = await h.messages.create(h.A, { templateId: t.id, values: { order_number: "A2" }, leadIds: [], reportRecipientIds: [ids[0]!], idempotencyKey: `k-${randomUUID()}` });
      assert.equal(onlyReport.recipients.length, 1);
      // another user's report list, and an out-of-team saved contact, are refused for a Manager
      await assert.rejects(() => h.messages.create(h.M, { templateId: t.id, values: { order_number: "x" }, leadIds: [], reportRecipientIds: [ids[0]!], idempotencyKey: `k-${randomUUID()}` }), /not available to you/);
      await assert.rejects(() => h.messages.create(h.M, { templateId: t.id, values: { order_number: "x" }, leadIds: [a.contact.id], idempotencyKey: `k-${randomUUID()}` }), /not available to you/);
      await assert.rejects(() => h.messages.create(h.A, { templateId: t.id, values: { order_number: "x" }, leadIds: [], reportRecipientIds: [], idempotencyKey: `k-${randomUUID()}` }), /at least one recipient/);
      assert.equal(h.sent.length, 4, "refused requests sent nothing");
    });
  });

  it("an approved template with an over-long variable is listed with the reason and cannot be previewed, sent or scheduled", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const bad = await tx.whatsAppTemplate.create({ data: { name: `ct_long_${randomUUID().slice(0, 6)}`, provider: "META", language: "en", body: "Report shows {{other_platforms_orders}} orders from other places.", variables: ["other_platforms_orders"], status: "APPROVED" } });
      const c = await h.contacts.add(h.A, { name: "One", phone: local(30) });
      const listed = (await h.messages.approvedTemplates()).find((t) => t.id === bad.id)!;
      assert.match(listed.sendProblem!, /other_platforms_orders\}\} is 22 characters/);
      assert.deepEqual(listed.fields.map((f) => f.name), ["other_platforms_orders"], "the Meta-side name is shown as it is - never silently renamed");
      await assert.rejects(() => h.messages.preview(bad.id, { other_platforms_orders: "4" }), /22 characters/);
      for (const sendAt of [null, new Date(Date.now() + 3_600_000).toISOString()]) await assert.rejects(() => h.messages.create(h.A, { templateId: bad.id, values: { other_platforms_orders: "4" }, leadIds: [c.contact.id], sendAt, idempotencyKey: `k-${randomUUID()}` }), (e: any) => e.statusCode === 400 && /22 characters/.test(e.message));
      assert.equal(h.sent.length, 0);
      assert.equal(await tx.customerMessageBatch.count({ where: { templateId: bad.id } }), 0);
      assert.equal((await tx.whatsAppTemplate.findUniqueOrThrow({ where: { id: bad.id } })).body.includes("other_platforms_orders"), true, "the stored template is untouched");
    });
  });
});

describe("saved contacts: two Admins adding the same number at once", () => {
  it("creates exactly one record every time (committed rows, parallel connections; the segment already exists, so nothing else serialises them)", async () => {
    const admin = await prisma.user.create({ data: { name: "cc", username: `ct-cc-${randomUUID()}`, role: Role.ADMIN } });
    const actor = { id: admin.id, role: Role.ADMIN, username: admin.username };
    const used: string[] = [];
    const nextPhone = () => { const p = `+91${8000000000 + Math.floor(Math.random() * 90_000_000)}`; used.push(p); return p; };
    try {
      await new CustomerContactService().add(actor, { name: "Warm up", phone: nextPhone() }); // commits the segment
      for (let round = 0; round < 5; round++) {
        const phone = nextPhone();
        const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => new CustomerContactService().add(actor, { name: `Racer ${i}`, phone })));
        assert.equal(await prisma.lead.count({ where: { normalizedMobile: phone } }), 1, `round ${round}: more than one record for one number`);
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
        assert.ok(results.filter((r) => r.status === "rejected").every((r) => /already a saved contact/.test((r as PromiseRejectedResult).reason.message)), JSON.stringify(results.map((r) => (r.status === "rejected" ? r.reason.message : "ok"))));
      }
    } finally {
      const leads = (await prisma.lead.findMany({ where: { normalizedMobile: { in: used } }, select: { id: true } })).map((l) => l.id);
      await prisma.activity.deleteMany({ where: { leadId: { in: leads } } });
      await prisma.lead.deleteMany({ where: { id: { in: leads } } });
      await prisma.segment.deleteMany({ where: { id: SAVED_CONTACTS_SEGMENT_ID, leads: { none: {} } } });
      await prisma.user.delete({ where: { id: admin.id } });
    }
  });
});
