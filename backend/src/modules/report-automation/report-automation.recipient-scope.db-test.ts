// Recipient and Shopify Summary restrictions for a Manager, on the ISOLATED test database only. Both tabs (Daily report, Customer Message) and every send path: save, preview, test send, scheduled send,
// reply release, Customer Message create / Send Now / scheduled send. All senders are fakes; every test runs in a transaction that is rolled back.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import ReportAutomationService from "./report-automation.service.js";
import { ReviewedCustomerMessageService } from "./report-automation.customer-message.test-helpers.js";
import { SUMMARY_TEMPLATE_NAME } from "./report-automation.summary-template.js";
import { SHOPIFY_SUMMARY_VARIABLES, type TemplateMetrics } from "./report-automation.template-metrics.js";
import type { ReportSources } from "./report-automation.report.js";
import type { ReportSendInput } from "./report-automation.sender.js";
import { COMPANY_FIGURES_ADMIN_ONLY } from "./report-automation.visibility.js";

class Rollback extends Error {}
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 120_000, maxWait: 30_000 });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

const OWN = "+919876600001"; // the Manager's own number
const STAFF = "+919876600002"; // a member of the Manager's team
const TEAM_CUSTOMER = "+919876600003"; // a CRM lead of the Manager's team
const OTHER_CUSTOMER = "+919876600004"; // a CRM lead of ANOTHER team
const STRANGER = "+919876600005"; // not in the CRM at all
const SEND = new Date("2026-11-19T03:30:00Z");
const sources: ReportSources = { overview: async () => [] as never, cancelledByUser: async () => new Map(), pendingFollowUps: async () => new Map() };
const NONE: TemplateMetrics = { website: null, abandoned: null, shopify: null };

async function world(tx: Prisma.TransactionClient) {
  const mk = (name: string, role: Role, extra: Record<string, unknown> = {}) => tx.user.create({ data: { name, username: `${name.toLowerCase()}-${randomUUID()}`, role, ...extra } as never });
  const admin = await mk("Admin", Role.ADMIN, { phone: "+919876600010" });
  const manager = await mk("ManagerA", Role.MANAGER, { phone: OWN });
  const other = await mk("ManagerB", Role.MANAGER, { phone: "+919876600011" });
  const staff = await mk("Rep", Role.SALESPERSON, { phone: STAFF });
  const group = await tx.group.create({ data: { name: `g-${randomUUID()}`, managerId: manager.id } });
  await tx.groupMember.create({ data: { groupId: group.id, userId: staff.id, joinedAt: new Date(), isActive: true } as never });
  const otherGroup = await tx.group.create({ data: { name: `g-${randomUUID()}`, managerId: other.id } });
  const lead = (first: string, phone: string, groupId: string) => tx.lead.create({ data: { leadNumber: `RS-${randomUUID().slice(0, 8)}`, firstName: first, lastName: "Test", mobile: phone, normalizedMobile: phone, groupId } });
  const teamLead = await lead("Team", TEAM_CUSTOMER, group.id);
  const otherLead = await lead("Other", OTHER_CUSTOMER, otherGroup.id);
  const actor = (u: { id: string; username: string; role: Role }) => ({ id: u.id, username: u.username, role: u.role });
  return { admin, manager, other, staff, group, teamLead, otherLead, actor };
}

const config = (recipients: { name: string; phone: string; enabled?: boolean }[], templateName = "daily_team_report") => ({ enabled: false, recipients, sendTime: "09:00", timezone: "Asia/Kolkata", reportFor: "YESTERDAY", dataDate: null, templateName, languageCode: "en", options: {} as never, sendText: true, sendExcel: false, includedUserIds: [] }) as never;

function reportService(tx: Prisma.TransactionClient, sent: string[]) {
  return new ReportAutomationService(tx, {
    now: () => SEND, sources, templateMetrics: async () => NONE,
    send: async (i: ReportSendInput) => { sent.push(i.recipient); return { providerMessageId: `wamid.${randomUUID()}`, provider: "META" }; },
    sendDocument: async (i: { recipient: string }) => { sent.push(`doc:${i.recipient}`); return { providerMessageId: "d", mediaId: "m", provider: "META" }; },
    sendDetail: async (i: { recipient: string }) => { sent.push(`detail:${i.recipient}`); return { providerMessageId: "t", provider: "META" }; },
    windowOpen: async () => false,
  } as never);
}

describe("Daily report: a Manager's recipient list holds only the Manager's team", () => {
  it("typed numbers: own, team member and team customer are accepted; another team's customer and a stranger are refused, and nothing is saved", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const svc = reportService(tx, []);
      const saved = await svc.saveConfig(w.actor(w.manager), config([{ name: "Me", phone: OWN }, { name: "Rep", phone: STAFF }, { name: "Customer", phone: TEAM_CUSTOMER }]));
      assert.deepEqual(saved.recipients.map((r) => r.phone), [OWN, STAFF, TEAM_CUSTOMER]);
      // the same number written differently is still recognised
      await svc.saveConfig(w.actor(w.manager), config([{ name: "Customer", phone: "9876600003" }]));

      for (const phone of [OTHER_CUSTOMER, STRANGER, "+14155550123"]) {
        await assert.rejects(() => svc.saveConfig(w.actor(w.manager), config([{ name: "Me", phone: OWN }, { name: "X", phone }])), (e: { statusCode?: number; message: string }) => e.statusCode === 403 && /do not belong to your team/.test(e.message));
      }
      const row = await tx.reportAutomation.findUniqueOrThrow({ where: { ownerId: w.manager.id }, include: { recipients: true } });
      assert.deepEqual(row.recipients.map((r) => r.phone), ["9876600003"], "the refused saves changed nothing (the last accepted list is kept)");
      // another manager's list: the first manager's team numbers are NOT theirs
      await assert.rejects(() => svc.saveConfig(w.actor(w.other), config([{ name: "Rep", phone: STAFF }])), /do not belong to your team/);
    });
  });

  it("Admin keeps any number", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const saved = await reportService(tx, []).saveConfig(w.actor(w.admin), config([{ name: "A", phone: STRANGER }, { name: "B", phone: OTHER_CUSTOMER }]));
      assert.equal(saved.recipients.length, 2);
    });
  });

  it("test send: a number that is no longer in the team (saved earlier) is refused before anything is sent", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const sent: string[] = [];
      const svc = reportService(tx, sent);
      await svc.saveConfig(w.actor(w.manager), config([{ name: "Me", phone: OWN }]));
      const automation = await tx.reportAutomation.findUniqueOrThrow({ where: { ownerId: w.manager.id } });
      await tx.reportRecipient.create({ data: { automationId: automation.id, phone: STRANGER, name: "Stale", position: 1 } });
      await assert.rejects(() => svc.sendTest(w.actor(w.manager)), /do not belong to your team/);
      assert.deepEqual(sent, []);
      assert.equal(await tx.reportDelivery.count({ where: { automationId: automation.id } }), 0, "no run was even created");
      await tx.reportRecipient.deleteMany({ where: { automationId: automation.id, phone: STRANGER } });
      await svc.sendTest(w.actor(w.manager));
      assert.ok(sent.some((s) => s === OWN), "the team's own number is sent");
    });
  });

  it("scheduled send: a stale out-of-team recipient is recorded as FAILED and never sent; the team's own number is sent", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const sent: string[] = [];
      const svc = reportService(tx, sent);
      await svc.saveConfig(w.actor(w.manager), { ...(config([{ name: "Me", phone: OWN }]) as object), enabled: true } as never);
      const automation = await tx.reportAutomation.findUniqueOrThrow({ where: { ownerId: w.manager.id } });
      await tx.reportRecipient.create({ data: { automationId: automation.id, phone: STRANGER, name: "Stale", position: 1 } });
      await tx.reportAutomation.update({ where: { id: automation.id }, data: { updatedAt: new Date(SEND.getTime() - 3_600_000) } });
      await svc.runDue();
      const rows = await tx.reportDeliveryRecipient.findMany({ where: { delivery: { automationId: automation.id } } });
      const byPhone = Object.fromEntries(rows.map((r) => [r.phone, r]));
      assert.equal(byPhone[STRANGER]?.status, "FAILED");
      assert.match(byPhone[STRANGER]?.error ?? "", /does not belong/);
      assert.equal(byPhone[STRANGER]?.attempts, 3, "never retried");
      assert.ok(!sent.some((s) => s.includes(STRANGER)), `nothing went to the stranger: ${sent}`);
      assert.ok(sent.includes(OWN), "the team's number was sent");
      await svc.runDue();
      assert.ok(!sent.some((s) => s.includes(STRANGER)), "still nothing after another tick");
    });
  });

  it("Admin scheduled send is unchanged: any listed number is sent", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const sent: string[] = [];
      const svc = reportService(tx, sent);
      await svc.saveConfig(w.actor(w.admin), { ...(config([{ name: "A", phone: STRANGER }]) as object), enabled: true } as never);
      await tx.reportAutomation.updateMany({ where: { ownerId: w.admin.id }, data: { updatedAt: new Date(SEND.getTime() - 3_600_000) } });
      await svc.runDue();
      assert.ok(sent.includes(STRANGER));
    });
  });
});

describe("Shopify Orders Summary: Admin only, in Daily report and Customer Message", () => {
  const summaryRow = { name: SUMMARY_TEMPLATE_NAME, provider: "META", language: "en", category: "UTILITY", body: "Date {{report_date}} total {{total_shopify_orders}} web {{website_orders}} tele {{telecaller_orders}} rev {{total_revenue}}", variables: [...SHOPIFY_SUMMARY_VARIABLES], status: "APPROVED", components: { providerStructure: { version: 1, components: [{ type: "BODY", text: "Date {{report_date}} total {{total_shopify_orders}} web {{website_orders}} tele {{telecaller_orders}} rev {{total_revenue}}" }] } } };
  // an approved template with the same five variables under another name is the Shopify Summary too
  const renamedRow = { ...summaryRow, name: `renamed_${randomUUID().slice(0, 6)}` };

  it("Daily report: a Manager cannot select it (by name or by its variables); an Admin can", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      await tx.whatsAppTemplate.create({ data: summaryRow as never });
      await tx.whatsAppTemplate.create({ data: renamedRow as never });
      const svc = reportService(tx, []);
      for (const name of [SUMMARY_TEMPLATE_NAME, renamedRow.name]) {
        await assert.rejects(() => svc.saveConfig(w.actor(w.manager), config([{ name: "Me", phone: OWN }], name)), (e: { message: string }) => e.message.includes("Shopify Orders Summary"));
      }
      assert.equal(await tx.reportAutomation.count({ where: { ownerId: w.manager.id } }), 0, "nothing saved");
      const ok = await svc.saveConfig(w.actor(w.admin), config([{ name: "A", phone: STRANGER }], SUMMARY_TEMPLATE_NAME));
      assert.equal(ok.templateName, SUMMARY_TEMPLATE_NAME);
    });
  });

  it("Customer Message: a Manager is not offered it, cannot preview it and cannot create a batch with it; the Admin can do all three", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const summary = await tx.whatsAppTemplate.create({ data: summaryRow as never });
      const renamed = await tx.whatsAppTemplate.create({ data: renamedRow as never });
      const plain = await tx.whatsAppTemplate.create({ data: { ...summaryRow, name: `plain_${randomUUID().slice(0, 6)}`, body: "Hi {{customer_name}}", variables: ["customer_name"], components: { providerStructure: { version: 1, components: [{ type: "BODY", text: "Hi {{customer_name}}" }] } } } as never });
      const sent: string[] = [];
      const svc = new ReviewedCustomerMessageService({ db: tx, now: () => new Date(), sender: async (i) => { sent.push(i.to); return { providerMessageId: "w" }; } });
      const names = async (u: { role: Role }) => (await svc.approvedTemplates(u)).map((t) => t.name);
      const manager = w.actor(w.manager);
      assert.ok(!(await names(manager)).includes(SUMMARY_TEMPLATE_NAME) && !(await names(manager)).includes(renamedRow.name));
      assert.ok((await names(manager)).includes(plain.name), "other approved templates stay available");
      assert.ok((await names(w.actor(w.admin))).includes(SUMMARY_TEMPLATE_NAME), "the Admin is still offered it");

      const vals = { report_date: "19 Nov", total_shopify_orders: "1", website_orders: "1", telecaller_orders: "0", total_revenue: "100" };
      for (const t of [summary, renamed]) {
        await assert.rejects(() => svc.preview(t.id, vals, manager), (e: { statusCode?: number; message: string }) => e.statusCode === 403 && e.message === COMPANY_FIGURES_ADMIN_ONLY);
        await assert.rejects(() => svc.create(manager, { templateId: t.id, values: vals, leadIds: [w.teamLead.id], idempotencyKey: `k-${randomUUID()}` }), (e: { statusCode?: number }) => e.statusCode === 403);
      }
      assert.equal(await tx.customerMessageBatch.count({ where: { createdById: w.manager.id } }), 0);
      assert.equal((await svc.preview(summary.id, vals, w.actor(w.admin))).ok, true, "Admin preview works");
      const adminBatch = await svc.create(w.actor(w.admin), { templateId: summary.id, values: vals, leadIds: [w.teamLead.id], idempotencyKey: `k-${randomUUID()}` });
      assert.ok(["PROCESSING", "COMPLETED"].includes(adminBatch.status), "Admin send works");
      assert.deepEqual(sent, [TEAM_CUSTOMER]);
    });
  });

  it("a Shopify Summary batch that reaches the sender for a Manager (created before the rule) is refused at send time", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const summary = await tx.whatsAppTemplate.create({ data: summaryRow as never });
      const sent: string[] = [];
      const svc = new ReviewedCustomerMessageService({ db: tx, now: () => new Date(), sender: async (i) => { sent.push(i.to); return { providerMessageId: "w" }; } });
      const vals = [{ name: "report_date", value: "19 Nov" }, { name: "total_shopify_orders", value: "1" }, { name: "website_orders", value: "1" }, { name: "telecaller_orders", value: "0" }, { name: "total_revenue", value: "100" }];
      const batch = await tx.customerMessageBatch.create({ data: { idempotencyKey: `old-${randomUUID()}`, requestHash: "0".repeat(64), templateSnapshot: { version: 1, name: summary.name, language: "en", category: "UTILITY", body: summary.body, variables: [...SHOPIFY_SUMMARY_VARIABLES], components: null } as never, templateId: summary.id, templateName: summary.name, templateLanguage: "en", templateBody: summary.body, values: vals as never, previewText: "x", status: "PROCESSING", startedAt: new Date(), createdById: w.manager.id, recipients: { create: [{ leadId: w.teamLead.id, name: "Team", phone: TEAM_CUSTOMER, status: "QUEUED", queuedAt: new Date() }] } } as never });
      await svc.process(batch.id);
      assert.deepEqual(sent, []);
      const r = await tx.customerMessageRecipient.findMany({ where: { batchId: batch.id } });
      assert.equal(r[0]!.status, "FAILED");
      assert.match(r[0]!.error ?? "", /Shopify Orders Summary/);
    });
  });
});

describe("Customer Message: recipients", () => {
  const body = { name: `rs_${randomUUID().slice(0, 6)}` };
  const template = (tx: Prisma.TransactionClient) => tx.whatsAppTemplate.create({ data: { name: body.name, provider: "META", language: "en", category: "MARKETING", body: "Hi {{customer_name}}", variables: ["customer_name"], status: "APPROVED", components: { providerStructure: { version: 1, components: [{ type: "BODY", text: "Hi {{customer_name}}" }] } } } as never });
  const values = { customer_name: "Asha" };

  it("a Manager may message a team lead, but not another team's lead, a stranger or a typed number outside the team; the Admin may message the typed number", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const t = await template(tx);
      const sent: string[] = [];
      const svc = new ReviewedCustomerMessageService({ db: tx, now: () => new Date(), sender: async (i) => { sent.push(i.to); return { providerMessageId: "w" }; } });
      const key = () => `k-${randomUUID()}`;
      const manager = w.actor(w.manager);
      const automation = await tx.reportAutomation.create({ data: { ownerId: w.manager.id, enabled: false, sendTime: "09:00", timezone: "Asia/Kolkata", reportFor: "YESTERDAY", languageCode: "en", options: {}, updatedAt: new Date() } as never });
      const listed = (phone: string, name: string) => tx.reportRecipient.create({ data: { automationId: automation.id, phone, name, position: 0 } });
      const stranger = await listed(STRANGER, "Stranger");
      const outsideLead = await listed(OTHER_CUSTOMER, "Other team");
      const own = await listed(OWN, "Me");
      const staffRow = await listed(STAFF, "Rep");

      // typed numbers (the Daily report list) outside the team
      for (const bad of [stranger, outsideLead]) {
        await assert.rejects(() => svc.create(manager, { templateId: t.id, values, leadIds: [], reportRecipientIds: [bad.id], idempotencyKey: key() }), (e: { statusCode?: number; message: string }) => e.statusCode === 403 && /do not belong to your team/.test(e.message));
      }
      // a mix: one good, one bad -> the whole request is refused (nothing partially sent)
      await assert.rejects(() => svc.create(manager, { templateId: t.id, values, leadIds: [w.teamLead.id], reportRecipientIds: [own.id, stranger.id], idempotencyKey: key() }), /do not belong to your team/);
      // another team's lead by id
      await assert.rejects(() => svc.create(manager, { templateId: t.id, values, leadIds: [w.otherLead.id], idempotencyKey: key() }), /not available to you/);
      assert.deepEqual(sent, []);
      assert.equal(await tx.customerMessageBatch.count({ where: { createdById: w.manager.id } }), 0);

      // the team: lead + own number + a team member typed in the list
      const ok = await svc.create(manager, { templateId: t.id, values, leadIds: [w.teamLead.id], reportRecipientIds: [own.id, staffRow.id], idempotencyKey: key() });
      assert.equal(ok.recipients.length, 3);
      assert.deepEqual([...sent].sort(), [OWN, STAFF, TEAM_CUSTOMER].sort());

      // Admin: any typed number
      const adminAuto = await tx.reportAutomation.create({ data: { ownerId: w.admin.id, enabled: false, sendTime: "09:00", timezone: "Asia/Kolkata", reportFor: "YESTERDAY", languageCode: "en", options: {}, updatedAt: new Date() } as never });
      const adminRow = await tx.reportRecipient.create({ data: { automationId: adminAuto.id, phone: STRANGER, name: "Anyone", position: 0 } });
      await svc.create(w.actor(w.admin), { templateId: t.id, values, leadIds: [], reportRecipientIds: [adminRow.id], idempotencyKey: key() });
      assert.ok((sent as string[]).includes(STRANGER));
    });
  });

  it("scheduled: a contact that leaves the Manager's team before the time is failed, not sent; a contact that stays is sent", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const t = await template(tx);
      const sent: string[] = [];
      const clock = { now: new Date() };
      const svc = new ReviewedCustomerMessageService({ db: tx, now: () => clock.now, sender: async (i) => { sent.push(i.to); return { providerMessageId: "w" }; } });
      const second = await tx.lead.create({ data: { leadNumber: `RS-${randomUUID().slice(0, 8)}`, firstName: "Stay", lastName: "Test", mobile: "+919876600006", normalizedMobile: "+919876600006", groupId: w.group.id } });
      const due = new Date(clock.now.getTime() + 3_600_000);
      const batch = await svc.create(w.actor(w.manager), { templateId: t.id, values, leadIds: [w.teamLead.id, second.id], sendAt: due.toISOString(), idempotencyKey: `k-${randomUUID()}` });
      await tx.lead.update({ where: { id: w.teamLead.id }, data: { groupId: (await tx.group.findFirstOrThrow({ where: { managerId: w.other.id } })).id } }); // moved to another team
      clock.now = new Date(due.getTime() + 30_000);
      await svc.runDue();
      assert.deepEqual(sent, ["+919876600006"]);
      const rows = Object.fromEntries((await tx.customerMessageRecipient.findMany({ where: { batchId: batch.id } })).map((r) => [r.phone, r]));
      assert.equal(rows[TEAM_CUSTOMER]!.status, "FAILED");
      assert.match(rows[TEAM_CUSTOMER]!.error ?? "", /does not belong to your team/);
      assert.equal(rows["+919876600006"]!.status, "SENT");
    });
  });
});
