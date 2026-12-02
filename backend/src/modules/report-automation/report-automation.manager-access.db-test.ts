// Report Automation for Managers, on the ISOLATED test database only. Part 1 calls the API directly through the real routers, the real module guard and real signed tokens, with committed rows that are
// removed afterwards: a Manager gets their own team and nobody else's. Part 2 (rolled back) covers what a Manager's report may carry. WhatsApp is never contacted.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { signToken } from "../../lib/jwt.js";
import { moduleAccessGuard } from "../../lib/userModuleAccess.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import reportRouter from "./report-automation.routes.js";
import ReportAutomationService from "./report-automation.service.js";
import { createWhatsAppReportSender, ReportSendRejected, type ReportSendInput } from "./report-automation.sender.js";
import { SUMMARY_TEMPLATE_NAME } from "./report-automation.summary-template.js";
import { SHOPIFY_SUMMARY_VARIABLES, type StructuredNeed, type StructuredValues, type TemplateMetrics } from "./report-automation.template-metrics.js";
import { COMPANY_FIGURES_ADMIN_ONLY, COMPANY_WIDE_VALUES } from "./report-automation.visibility.js";
import type { ReportSources } from "./report-automation.report.js";

const tag = randomUUID().slice(0, 8);
type U = { id: string; username: string; role: Role; name: string };
const ids: string[] = [];
const user = async (name: string, role: Role, extra: Record<string, unknown> = {}) => {
  const u = await prisma.user.create({ data: { name: `${name} ${tag}`, username: `${name.toLowerCase()}-${tag}`, role, ...extra } as never });
  ids.push(u.id);
  return u as unknown as U;
};
let admin: U, managerA: U, managerB: U, repA: U, repB: U;
const run: { id: string; recipientId: string } = { id: "", recipientId: "" };
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let base = "";

before(async () => {
  admin = await user("Admin", Role.ADMIN);
  managerA = await user("ManagerA", Role.MANAGER);
  managerB = await user("ManagerB", Role.MANAGER, { phone: "+919811122233" });
  repA = await user("RepA", Role.SALESPERSON, { reportingManagerId: managerA.id });
  repB = await user("RepB", Role.SALESPERSON, { reportingManagerId: managerB.id });
  // Manager A has settings, a past run and a snapshot that was stored BEFORE the rule, still holding store-wide numbers
  const automation = await prisma.reportAutomation.create({ data: { ownerId: managerA.id, enabled: false, sendTime: "09:00", timezone: "Asia/Kolkata", reportFor: "YESTERDAY", templateName: "daily_team_report", languageCode: "en", options: {}, updatedAt: new Date() } as never });
  const delivery = await prisma.reportDelivery.create({ data: { automationId: automation.id, kind: "TEST", reportDate: "2026-11-18", recipient: "+919876543210", status: "FAILED" } as never });
  const recipient = await prisma.reportDeliveryRecipient.create({ data: { deliveryId: delivery.id, name: `A owner ${tag}`, phone: "+919876543210", status: "FAILED", attempts: 1, txtStatus: "SKIPPED", docStatus: "SKIPPED" } as never });
  await prisma.reportSnapshot.create({
    data: { deliveryId: delivery.id, reportDate: "2026-11-18", timezone: "Asia/Kolkata", generatedAt: new Date(), values: { report_date: "18 Nov 2026", total_shopify_orders: "7777", total_revenue: "88,88,888.00", web_total_orders: "6666", aband_total_leads: "3" }, figures: { website: { totalOrders: 6666 }, shopify: { totalOrders: 7777 }, abandoned: { totalLeads: 3 } } },
  });
  run.id = delivery.id;
  run.recipientId = recipient.id;

  const app = express();
  app.use(express.json());
  app.use("/api", moduleAccessGuard); // as in routes.ts: ahead of the module routers
  app.use("/api/report-automation", reportRouter);
  app.use(errorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/report-automation`;
});

after(async () => {
  server?.close();
  const automations = (await prisma.reportAutomation.findMany({ where: { ownerId: { in: ids } }, select: { id: true } })).map((a) => a.id);
  await prisma.reportSnapshot.deleteMany({ where: { delivery: { automationId: { in: automations } } } });
  await prisma.reportDeliveryRecipient.deleteMany({ where: { delivery: { automationId: { in: automations } } } });
  await prisma.reportDelivery.deleteMany({ where: { automationId: { in: automations } } });
  await prisma.reportRecipient.deleteMany({ where: { automationId: { in: automations } } });
  await prisma.reportAutomation.deleteMany({ where: { id: { in: automations } } });
  await prisma.user.updateMany({ where: { id: { in: ids } }, data: { reportingManagerId: null } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

async function call(method: string, path: string, as: U | null, body?: unknown, username?: string) {
  const token = as ? signToken({ sub: as.id, role: as.role, username: username ?? as.username }) : null;
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

const READS = ["/config", "/preview", "/deliveries", "/status", "/tracking", "/snapshots", "/scheduled", "/customer-messages", "/customer-messages/saved-contacts"];
const ADMIN_ONLY: [string, string, unknown?][] = [
  ["POST", "/scheduled/cancel", {}],
  ["DELETE", "/deliveries/11111111-1111-4111-8111-111111111111"],
  ["GET", "/templates/approved"],
  ["POST", "/templates/add", {}],
  // adding / saving a contact is for Managers too (see report-automation.contact-access.db-test.ts); removing from the shared list stays Admin only
  ["DELETE", "/customer-messages/saved-contacts/11111111-1111-4111-8111-111111111111"],
];

describe("direct API access by role", () => {
  it("Admin and Manager can read every Report Automation screen", async () => {
    for (const who of [admin, managerA, managerB]) for (const path of READS) assert.equal((await call("GET", path, who)).status, 200, `${who.role} ${path}`);
  });

  it("the Manager account that had been restricted from the module now gets through, and is still restricted elsewhere", async () => {
    for (const path of READS) assert.equal((await call("GET", path, managerB, undefined, "aditya_awl")).status, 200, path);
    const token = signToken({ sub: managerB.id, role: Role.MANAGER, username: "aditya_awl" });
    let refused: number | undefined;
    moduleAccessGuard({ headers: { authorization: `Bearer ${token}` }, method: "GET", path: "/audit" } as never, {} as never, (e?: unknown) => (refused = (e as { statusCode?: number } | undefined)?.statusCode));
    assert.equal(refused, 403);
  });

  it("Salesperson, HR, Recruiter and a missing token are refused on every read and write", async () => {
    const writes: [string, string, unknown?][] = [["PUT", "/config", {}], ["PUT", "/enabled", { enabled: true }], ["POST", "/test-send", { confirm: true }], [`POST`, `/deliveries/${run.recipientId}/retry`, {}], ["POST", "/customer-messages", {}], ["POST", "/customer-messages/preview", {}], ...ADMIN_ONLY];
    const all: [string, string, unknown?][] = [...READS.map((p): [string, string] => ["GET", p]), ...writes];
    for (const [method, path, body] of all) {
      assert.equal((await call(method, path, null, body)).status, 401, `anonymous ${method} ${path}`);
      for (const role of [Role.SALESPERSON, Role.HR, Role.RECRUITER]) assert.equal((await call(method, path, { ...repA, role }, body)).status, 403, `${role} ${method} ${path}`);
    }
  });

  it("the Admin-only actions stay Admin-only: a Manager is refused, an Admin passes the gate", async () => {
    for (const [method, path, body] of ADMIN_ONLY) {
      assert.equal((await call(method, path, managerA, body)).status, 403, `MANAGER ${method} ${path}`);
      assert.notEqual((await call(method, path === "/templates/approved" ? "/templates/add" : path, admin, body)).status, 403, `ADMIN ${method} ${path}`);
    }
  });
});

describe("direct API access is scoped to the Manager's own team", () => {
  const names = async (who: U) => {
    const r = await call("GET", "/preview?date=2026-11-18", who);
    assert.equal(r.status, 200, r.text);
    return { listed: (r.json.data.data.scope as { id: string }[]).map((p) => p.id), people: (r.json.data.data.people as { id: string }[]).map((p) => p.id), text: r.text as string };
  };

  it("preview: each Manager sees only their own telecallers; the Admin sees both teams", async () => {
    const a = await names(managerA);
    assert.deepEqual([a.listed, a.people], [[repA.id], [repA.id]]);
    assert.ok(!a.text.includes(repB.id) && !a.text.includes(repB.name));
    const b = await names(managerB);
    assert.deepEqual(b.listed, [repB.id]);
    assert.ok(!b.text.includes(repA.id) && !b.text.includes(repA.name));
    const all = await names(admin);
    assert.ok(all.listed.includes(repA.id) && all.listed.includes(repB.id));
  });

  it("naming another team's telecaller in the saved roster adds nobody", async () => {
    const saved = await call("PUT", "/config", managerB, { enabled: false, recipients: [{ name: "B owner", phone: "+919811122233" }], sendTime: "09:00", timezone: "Asia/Kolkata", reportFor: "YESTERDAY", templateName: "daily_team_report", languageCode: "en", options: { teamSummary: true, calls: true, leads: true, sales: true, followUps: true }, sendText: true, sendExcel: false, includedUserIds: [repA.id] });
    assert.equal(saved.status, 200, saved.text);
    const b = await names(managerB);
    assert.deepEqual([b.people, b.listed], [[], [repB.id]]);
    assert.ok(!b.text.includes(repA.name));
  });

  it("settings, history, tracking, schedules and snapshots belong to their owner: another Manager and the Admin get their own, not Manager A's", async () => {
    assert.equal((await call("GET", "/deliveries", managerA)).json.data.items.length, 1);
    assert.equal((await call("GET", `/tracking?runId=${run.id}`, managerA)).status, 200);
    for (const other of [managerB, admin]) {
      for (const path of ["/config", "/deliveries", "/tracking", "/scheduled", "/snapshots"]) {
        const r = await call("GET", path, other);
        assert.ok(!r.text.includes(run.id) && !r.text.includes(`A owner ${tag}`) && !r.text.includes("9876543210"), `${other.name} ${path}`);
      }
      // refused as not found; an owner with no settings of their own gets the empty answer, which names no run
      const tracked = await call("GET", `/tracking?runId=${run.id}`, other);
      if (tracked.status !== 404) assert.deepEqual([tracked.status, tracked.json.data], [200, { runs: [], run: null }], other.name);
      assert.equal((await call("POST", `/deliveries/${run.recipientId}/retry`, other, {})).status, 404, `${other.name} retry`);
    }
    assert.equal((await prisma.reportDeliveryRecipient.findUniqueOrThrow({ where: { id: run.recipientId } })).attempts, 1, "nothing was retried");
  });

  it("a snapshot stored earlier with store-wide numbers does not show them to its Manager", async () => {
    const r = await call("GET", "/snapshots", managerA);
    const [item] = r.json.data.items;
    assert.deepEqual([item.values.total_shopify_orders, item.values.total_revenue, item.values.web_total_orders, item.values.aband_total_leads], ["N/A", "N/A", "N/A", "3"]);
    assert.deepEqual(item.figures, { website: null, shopify: null, abandoned: { totalLeads: 3 } });
    assert.doesNotMatch(r.text, /7777|6666|88,88,888/);
  });
});

// ---------------------------------------------------------------------------------------------- what a Manager's report may carry
class Rollback extends Error {}
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 120_000, maxWait: 30_000 });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}
const SEND = new Date("2026-11-19T03:30:00Z");
const STORE: TemplateMetrics = {
  website: { totalOrders: 6666, totalRevenue: 5555555, codOrders: 3, prepaidOrders: 74, otherOrders: 1 },
  abandoned: { totalLeads: 12, ordersConverted: 4, revenue: 900, codOrders: 3, prepaidOrders: 1 },
  shopify: { totalOrders: 7777, websiteOrders: 6666, telecallerOrders: 1111, telecallerSuccessfulOrders: 1000, totalRevenue: 8888888 },
};
const sources: ReportSources = { overview: async () => [] as never, cancelledByUser: async () => new Map(), pendingFollowUps: async () => new Map() };

async function harness(tx: Prisma.TransactionClient, role: Role, need: StructuredNeed) {
  const owner = await tx.user.create({ data: { name: "Owner", username: `o-${randomUUID()}`, role, phone: "+919876500001" } }); // the owner's own number is on their report list
  const actor = { id: owner.id, username: owner.username, role };
  const sent: StructuredValues[] = [];
  const attempts: string[] = [];
  const refuse = { next: false };
  const svc = new ReportAutomationService(tx, {
    now: () => SEND, sources, templateMetrics: async () => STORE,
    send: async (i: ReportSendInput) => {
      attempts.push(i.recipient);
      const values = await i.structured!(need);
      if (refuse.next) throw new ReportSendRejected("Meta refused (test)");
      sent.push(values);
      return { providerMessageId: `wamid.${randomUUID()}`, provider: "META" };
    },
    sendDocument: async () => ({ providerMessageId: "d", mediaId: "m", provider: "META" }),
    sendDetail: async () => ({ providerMessageId: "t", provider: "META" }),
    windowOpen: async () => false,
  });
  await svc.saveConfig(actor, { enabled: true, recipients: [{ name: "Owner", phone: "+919876500001" }], sendTime: "09:00", timezone: "Asia/Kolkata", reportFor: "YESTERDAY", dataDate: null, templateName: "daily_team_report", languageCode: "en", options: {} as never, sendText: true, sendExcel: false, includedUserIds: [] } as never);
  await tx.reportAutomation.updateMany({ where: { ownerId: owner.id }, data: { updatedAt: new Date(SEND.getTime() - 3_600_000) } });
  const snapshots = () => tx.reportSnapshot.findMany({ where: { delivery: { automation: { ownerId: owner.id } } } });
  const results = () => tx.reportDeliveryRecipient.findMany({ where: { delivery: { automation: { ownerId: owner.id } } } });
  return { owner, actor, svc, sent, attempts, refuse, snapshots, results };
}
const STORE_NUMBERS = /6666|7777|1111|1000|55,55,555|88,88,888|5555555|8888888/;

describe("what a Manager's report may carry", () => {
  it("website + abandoned template: sent with the team's abandoned figures and N/A for the website; what is stored holds no store-wide number", async () => {
    await inRollback(async (tx) => {
      const w = await harness(tx, Role.MANAGER, { legacy: true });
      await w.svc.sendTest(w.actor);
      assert.equal(w.sent.length, 1);
      for (const key of COMPANY_WIDE_VALUES) assert.equal(w.sent[0]![key], "N/A", key);
      assert.deepEqual([w.sent[0]!.aband_total_leads, w.sent[0]!.aband_revenue], ["12", "900"]);
      const [stored] = await w.snapshots();
      assert.ok(stored, "a Manager's report is still frozen in history");
      assert.doesNotMatch(JSON.stringify([stored.values, stored.figures]), STORE_NUMBERS);
    });
  });

  it("Shopify Orders Summary: a Manager's test send, scheduled send and retry are all refused with the reason; nothing is sent or stored", async () => {
    await inRollback(async (tx) => {
      const w = await harness(tx, Role.MANAGER, { shopify: true });
      const test = await w.svc.sendTest(w.actor);
      await w.svc.runDue();
      const rows = await w.results();
      assert.equal(rows.length, 2, "one test run and one scheduled run");
      for (const r of rows) assert.deepEqual([r.status, r.error], ["FAILED", `${COMPANY_FIGURES_ADMIN_ONLY} Nothing was sent.`]);
      await w.svc.retryRecipient(w.actor, test.recipients[0]!.id);
      assert.ok(w.attempts.length >= 3);
      assert.equal(w.sent.length, 0);
      assert.equal((await w.snapshots()).length, 0);
    });
  });

  it("a retry that reuses a snapshot stored with store-wide numbers sends them as N/A", async () => {
    await inRollback(async (tx) => {
      const w = await harness(tx, Role.MANAGER, { legacy: true });
      w.refuse.next = true;
      const test = await w.svc.sendTest(w.actor);
      // stored snapshots cannot be edited (database trigger), so one "from before the rule" is put in its place
      await tx.reportSnapshot.deleteMany({ where: { deliveryId: test.id } });
      await tx.reportSnapshot.create({ data: { deliveryId: test.id, reportDate: "2026-11-18", timezone: "Asia/Kolkata", generatedAt: SEND, values: { report_date: "18 Nov 2026", web_total_orders: "6666", total_revenue: "88,88,888.00", aband_total_leads: "12" }, figures: {} } });
      assert.equal((await w.snapshots()).length, 1);
      w.refuse.next = false;
      await w.svc.retryRecipient(w.actor, test.recipients[0]!.id);
      assert.deepEqual([w.sent[0]!.web_total_orders, w.sent[0]!.total_revenue, w.sent[0]!.aband_total_leads], ["N/A", "N/A", "12"]);
    });
  });

  it("an Admin's reports are unchanged: both template shapes carry the store's figures", async () => {
    await inRollback(async (tx) => {
      const legacy = await harness(tx, Role.ADMIN, { legacy: true });
      await legacy.svc.sendTest(legacy.actor);
      assert.equal(legacy.sent[0]!.web_total_orders, "6666");
      const summary = await harness(tx, Role.ADMIN, { shopify: true });
      await summary.svc.sendTest(summary.actor);
      assert.equal(summary.sent[0]!.total_shopify_orders, "7777");
      assert.equal(((await summary.svc.snapshots(summary.actor, 1, 10)).items[0]!.values as Record<string, string>).total_shopify_orders, "7777");
    });
  });

  it("through the REAL sender, a Manager's approved Shopify Summary template is refused before any provider is looked up", async () => {
    await inRollback(async (tx) => {
      await tx.whatsAppTemplate.deleteMany({ where: { name: SUMMARY_TEMPLATE_NAME } });
      await tx.whatsAppTemplate.create({ data: { name: SUMMARY_TEMPLATE_NAME, provider: "META", language: "en", category: "UTILITY", body: "Summary", variables: [...SHOPIFY_SUMMARY_VARIABLES] as never, status: "APPROVED" } });
      const w = await harness(tx, Role.MANAGER, { shopify: true });
      const send = createWhatsAppReportSender(tx);
      await assert.rejects(
        () => send({ recipient: "+919876500001", templateName: SUMMARY_TEMPLATE_NAME, languageCode: "en", text: "x", structured: () => Promise.reject(new ReportSendRejected(`${COMPANY_FIGURES_ADMIN_ONLY} Nothing was sent.`)) }),
        (e: Error) => e instanceof ReportSendRejected && e.message.startsWith(COMPANY_FIGURES_ADMIN_ONLY),
      );
      // the page: not offered to a Manager, offered to an Admin
      const manager = await w.svc.status(w.actor);
      assert.ok(!manager.whatsapp.templates.some((t) => t.name === SUMMARY_TEMPLATE_NAME));
      assert.equal(manager.whatsapp.unusableTemplates.find((t) => t.name === SUMMARY_TEMPLATE_NAME)?.reason, COMPANY_FIGURES_ADMIN_ONLY);
      assert.equal(manager.summaryTemplate.state, "ADMIN_ONLY");
      const boss = await tx.user.create({ data: { name: "Boss", username: `b-${randomUUID()}`, role: Role.ADMIN } });
      const adminStatus = await w.svc.status({ id: boss.id, username: boss.username, role: Role.ADMIN });
      assert.ok(adminStatus.whatsapp.templates.some((t) => t.name === SUMMARY_TEMPLATE_NAME));
      assert.equal(adminStatus.summaryTemplate.state, "READY");
    });
  });
});
