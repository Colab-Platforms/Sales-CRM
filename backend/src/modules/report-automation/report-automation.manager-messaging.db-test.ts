// A Manager using Customer Message and the report export, on the ISOLATED test database only. A custom approved template is previewed, sent (to a FAKE sender) and scheduled; another team's contacts,
// messages and telecallers stay out of reach. Nothing here can contact WhatsApp: service sends use a fake sender, and the direct API calls only schedule (far ahead, with no scheduler running) and cancel.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import ExcelJS from "exceljs";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { signToken } from "../../lib/jwt.js";
import { moduleAccessGuard } from "../../lib/userModuleAccess.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import reportRouter from "./report-automation.routes.js";
import ReportAutomationService from "./report-automation.service.js";
import { ReviewedCustomerMessageService } from "./report-automation.customer-message.test-helpers.js";
import { reviewTokenOf } from "./report-automation.customer-message.review.js";

const tag = `mm${randomUUID().slice(0, 6)}`;
const TEMPLATE = `${tag}_diwali_greeting`;
const BODY = "Hello {{customer_name}}, your order ships soon.";
type U = { id: string; username: string; role: Role; name: string };
const actor = (u: U) => ({ id: u.id, username: u.username, role: u.role });
const made = { users: [] as string[], groups: [] as string[], leads: [] as string[] };
let admin: U, managerA: U, managerB: U, repA: U, repB: U;
let leadA = "", leadB = "", templateId = "";
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let base = "";

before(async () => {
  const user = async (name: string, role: Role, extra: Record<string, unknown> = {}) => {
    const u = await prisma.user.create({ data: { name: `${name} ${tag}`, username: `${name.toLowerCase()}-${tag}`, role, ...extra } as never });
    made.users.push(u.id);
    return u as unknown as U;
  };
  admin = await user("Admin", Role.ADMIN);
  managerA = await user("ManagerA", Role.MANAGER, { phone: "+919876500009" });
  managerB = await user("ManagerB", Role.MANAGER, { phone: "+919876500019" });
  repA = await user("RepA", Role.SALESPERSON, { reportingManagerId: managerA.id });
  repB = await user("RepB", Role.SALESPERSON, { reportingManagerId: managerB.id });
  const lead = async (manager: U, firstName: string, phone: string) => {
    const group = await prisma.group.create({ data: { name: `${tag}-${firstName}`, managerId: manager.id }, select: { id: true } });
    made.groups.push(group.id);
    const l = await prisma.lead.create({ data: { leadNumber: `${tag}-${firstName}`, firstName, lastName: tag, mobile: phone, normalizedMobile: phone, groupId: group.id }, select: { id: true } });
    made.leads.push(l.id);
    return l.id;
  };
  leadA = await lead(managerA, "Asha", "+919876522201");
  leadB = await lead(managerB, "Bharat", "+919876522202");
  const template = await prisma.whatsAppTemplate.create({
    data: { name: TEMPLATE, provider: "META", language: "en", category: "MARKETING", body: BODY, variables: ["customer_name"], status: "APPROVED", components: { providerStructure: { version: 1, components: [{ type: "BODY", text: BODY }] } } },
  });
  templateId = template.id;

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
  await prisma.lead.deleteMany({ where: { id: { in: made.leads } } });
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
const values = { customer_name: "Asha" };
const inTwoDays = () => new Date(Date.now() + 48 * 3_600_000).toISOString();

describe("direct API: a Manager schedules a custom approved template for their own contact", () => {
  it("the restricted Manager account can list templates, see only its team's contacts, preview, schedule, read and cancel", async () => {
    const as = (method: string, path: string, body?: unknown) => call(method, path, managerA, body, "aditya_awl");
    const templates = await as("GET", "/templates");
    assert.equal(templates.status, 200, templates.text);
    assert.ok(templates.text.includes(TEMPLATE), "the custom approved template is offered");
    const contacts = await as("GET", `/contacts?search=${tag}`);
    assert.deepEqual((contacts.json.data as { id: string }[]).map((c) => c.id), [leadA], contacts.text);
    const preview = await as("POST", "/preview", { templateId, values });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json.data.text, "Hello Asha, your order ships soon.");

    const created = await as("POST", "", { templateId, values, leadIds: [leadA], sendAt: inTwoDays(), idempotencyKey: `${tag}-api-1`, reviewToken: preview.json.data.reviewToken });
    assert.ok(created.status < 300, created.text);
    const id = created.json.data.id as string;
    assert.equal(created.json.data.status, "SCHEDULED");
    assert.equal((await as("GET", `/${id}`)).status, 200);

    // another Manager can neither see nor cancel it; a Salesperson is refused outright; the Admin sees it
    assert.equal((await call("GET", `/${id}`, managerB)).status, 404);
    assert.equal((await call("POST", `/${id}/cancel`, managerB)).status, 404);
    assert.ok(!(await call("GET", "", managerB)).text.includes(id));
    for (const [method, path] of [["GET", ""], ["GET", `/${id}`], ["POST", `/${id}/cancel`], ["GET", "/templates"], ["GET", "/contacts?search=a"]] as const) assert.equal((await call(method, path, repA)).status, 403, `${method} ${path}`);
    assert.equal((await call("POST", "", repA, { templateId, values, leadIds: [leadA], idempotencyKey: `${tag}-rep-1`, reviewToken: preview.json.data.reviewToken })).status, 403);
    assert.ok((await call("GET", "", admin)).text.includes(id));

    assert.equal((await as("POST", `/${id}/cancel`)).status, 200);
    assert.deepEqual((await prisma.customerMessageRecipient.findMany({ where: { batchId: id }, select: { status: true, attempts: true } })), [{ status: "CANCELLED", attempts: 0 }]);
  });

  it("another team's contact is refused, even by id", async () => {
    const preview = await call("POST", "/preview", managerA, { templateId, values });
    const r = await call("POST", "", managerA, { templateId, values, leadIds: [leadB], sendAt: inTwoDays(), idempotencyKey: `${tag}-api-2`, reviewToken: preview.json.data.reviewToken });
    assert.ok(r.status >= 400 && r.status < 500, r.text);
    assert.match(r.json.message, /not available to you/);
    assert.ok(!r.text.includes("9876522202"), "the other team's number is not echoed");
    assert.equal(await prisma.customerMessageBatch.count({ where: { idempotencyKey: `${tag}-api-2` } }), 0);
  });
});

describe("direct API: recipients and the Shopify Summary, for the restricted Manager, an ordinary Manager, the Admin and a Salesperson", () => {
  const config = (phone: string, templateName = "daily_team_report") => ({ enabled: false, recipients: [{ name: "X", phone }], sendTime: "09:00", timezone: "Asia/Kolkata", reportFor: "YESTERDAY", templateName, languageCode: "en", options: { teamSummary: true, calls: true, leads: true, sales: true, followUps: true }, sendText: true, sendExcel: false, includedUserIds: [] });
  const daily = (method: string, path: string, as: U, body?: unknown, username?: string) => call(method, `/../${path}`, as, body, username);

  it("Daily report list: a typed number outside the team is refused (403) for both kinds of Manager; their own number and the Admin's any number are accepted; a Salesperson is refused outright", async () => {
    for (const username of ["aditya_awl", undefined]) {
      const bad = await daily("PUT", "config", managerA, config("+919876599999"), username);
      assert.equal(bad.status, 403, bad.text);
      assert.match(bad.json.message, /do not belong to your team/);
      assert.equal((await daily("PUT", "config", managerA, config("+919876500009"), username)).status, 200, "the Manager's own number");
    }
    assert.equal((await daily("PUT", "config", admin, config("+919876599999"))).status, 200, "Admin: any number");
    assert.equal((await daily("PUT", "config", repA, config("+919876500009"))).status, 403);
  });

  it("Shopify Summary through the API: refused for both Managers in Customer Message and in the Daily report; offered to and usable by the Admin", async () => {
    const summary = await prisma.whatsAppTemplate.create({ data: { name: `aayushwellness_daily_team_report_3_${tag}`, provider: "META", language: "en", category: "UTILITY", body: "D {{report_date}} {{total_shopify_orders}} {{website_orders}} {{telecaller_orders}} {{total_revenue}}", variables: ["report_date", "total_shopify_orders", "website_orders", "telecaller_orders", "total_revenue"], status: "APPROVED", components: { providerStructure: { version: 1, components: [{ type: "BODY", text: "D {{report_date}} {{total_shopify_orders}} {{website_orders}} {{telecaller_orders}} {{total_revenue}}" }] } } } as never });
    try {
      const vals = { report_date: "19 Nov", total_shopify_orders: "1", website_orders: "1", telecaller_orders: "0", total_revenue: "100" };
      const token = (await call("POST", "/preview", admin, { templateId: summary.id, values: vals })).json.data.reviewToken as string; // a valid token, so the refusal can only be the rule
      for (const username of ["aditya_awl", undefined]) {
        assert.ok(!(await call("GET", "/templates", managerA, undefined, username)).text.includes(summary.name), "not offered");
        assert.equal((await call("POST", "/preview", managerA, { templateId: summary.id, values: vals }, username)).status, 403);
        assert.equal((await call("POST", "", managerA, { templateId: summary.id, values: vals, leadIds: [leadA], sendAt: inTwoDays(), idempotencyKey: `${tag}-sum-${username ?? "m"}`, reviewToken: token }, username)).status, 403);
        assert.equal((await daily("PUT", "config", managerA, config("+919876500009", summary.name), username)).status, 403);
      }
      assert.ok((await call("GET", "/templates", admin)).text.includes(summary.name), "Admin is offered it");
      assert.equal((await call("POST", "/preview", admin, { templateId: summary.id, values: vals })).status, 200);
      assert.equal((await daily("PUT", "config", admin, config("+919876500009", summary.name))).status, 200);
      assert.equal(await prisma.customerMessageBatch.count({ where: { createdById: managerA.id, templateName: summary.name } }), 0);
    } finally {
      await prisma.reportRecipient.deleteMany({ where: { automation: { ownerId: { in: [admin.id, managerA.id] } } } });
      await prisma.reportAutomation.deleteMany({ where: { ownerId: { in: [admin.id, managerA.id] } } });
      await prisma.whatsAppTemplate.delete({ where: { id: summary.id } });
    }
  });
});

class Rollback extends Error {}
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 120_000, maxWait: 30_000 });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

describe("sending (to a fake sender): Send Now and a scheduled send", () => {
  it("a Manager's message goes once to their own contact, now and when its time comes, with the typed value", async () => {
    await inRollback(async (tx) => {
      const sent: { to: string; templateName: string; params: string[] }[] = [];
      const clock = { now: new Date() };
      const service = new ReviewedCustomerMessageService({ db: tx, now: () => clock.now, sender: async (i) => { sent.push(i); return { providerMessageId: `wamid.${randomUUID()}` }; } });
      assert.equal(reviewTokenOf(await tx.whatsAppTemplate.findUniqueOrThrow({ where: { id: templateId } })), (await service.preview(templateId, values)).reviewToken);

      await service.create(actor(managerA), { templateId, values, leadIds: [leadA], idempotencyKey: `${tag}-now` });
      assert.deepEqual(sent.map((s) => [s.to, s.templateName, s.params]), [["+919876522201", TEMPLATE, ["Asha"]]]);

      const due = new Date(clock.now.getTime() + 3_600_000);
      await service.create(actor(managerA), { templateId, values, leadIds: [leadA], sendAt: due.toISOString(), idempotencyKey: `${tag}-later` });
      await service.runDue();
      assert.equal(sent.length, 1, "nothing before its time");
      clock.now = new Date(due.getTime() + 30_000);
      await service.runDue();
      await service.runDue();
      assert.equal(sent.length, 2, "once");

      // the history also holds the one the direct-API test scheduled and cancelled: it stays cancelled, with nothing sent
      const history = await service.list(actor(managerA));
      for (const b of history.filter((x) => x.status === "CANCELLED")) assert.equal(b.counts.SENT, 0);
      const mine = history.filter((b) => b.status !== "CANCELLED");
      assert.deepEqual(mine.map((b) => b.counts.SENT), [1, 1]);
      assert.equal((await service.list(actor(managerB))).length, 0);
      await assert.rejects(() => service.getBatch(actor(managerB), mine[0]!.id), /Message not found/);
    });
  });
});

describe("the report export (Excel) and detailed text hold only the owner's team", () => {
  async function exportFor(owner: U) {
    let out = { cells: "", text: "" };
    await inRollback(async (tx) => {
      const files: Buffer[] = [];
      const texts: string[] = [];
      // the real team rules (default data sources); only WhatsApp is fake, with the 24-hour window open so the file and the text are produced
      const service = new ReportAutomationService(tx, {
        templateMetrics: async () => ({ website: null, abandoned: null, shopify: null }),
        send: async () => ({ providerMessageId: "n", provider: "META" }),
        sendDocument: async (i) => { files.push(Buffer.from(i.bytes)); return { providerMessageId: "d", mediaId: "m", provider: "META" }; },
        sendDetail: async (i) => { texts.push(i.text); return { providerMessageId: "t", provider: "META" }; },
        windowOpen: async () => true,
      });
      await tx.reportRecipient.deleteMany({ where: { automation: { ownerId: owner.id } } });
      await service.saveConfig(actor(owner), { enabled: false, recipients: [{ name: "Me", phone: (await prisma.user.findUniqueOrThrow({ where: { id: owner.id }, select: { phone: true } })).phone ?? "+919876500009" }], sendTime: "09:00", timezone: "Asia/Kolkata", reportFor: "YESTERDAY", dataDate: null, templateName: "daily_team_report", languageCode: "en", options: { teamSummary: true, calls: true, leads: true, sales: true, followUps: true }, sendText: true, sendExcel: true, includedUserIds: [] } as never);
      await service.sendTest(actor(owner));
      assert.equal(files.length, 1, "one Excel file");
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(files[0] as never);
      const cells: string[] = [];
      book.eachSheet((sheet) => sheet.eachRow((row) => row.eachCell((cell) => cells.push(String(cell.text)))));
      out = { cells: cells.join(" | "), text: texts.join(" ") };
    });
    return out;
  }

  it("each Manager's file and text name their own telecaller and never the other team's; the Admin's name both", async () => {
    for (const [manager, own, other] of [[managerA, repA, repB], [managerB, repB, repA]] as const) {
      const file = await exportFor(manager);
      assert.ok(file.cells.includes(own.name), `${manager.name} file has ${own.name}`);
      for (const where of [file.cells, file.text]) assert.ok(!where.includes(other.name) && !where.includes(other.id), `${manager.name} must not see ${other.name}`);
      assert.ok(file.text.includes(own.name), `${manager.name} text`);
    }
    const all = await exportFor(admin);
    assert.ok(all.cells.includes(repA.name) && all.cells.includes(repB.name));
  });
});
