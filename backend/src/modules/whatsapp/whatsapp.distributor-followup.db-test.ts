// Distributor follow-up automation, end to end on real tables (isolated crm_iso only). Meta is a FAKE provider: nothing is ever sent, and no template is submitted anywhere.
// Flow: bulk-send template 1 -> signed Meta webhook with the "Yes, I'm Interested" tap -> template 2 is sent in the same conversation.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { signToken } from "../../lib/jwt.js";
import { Role } from "../../../generated/prisma/enums.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import { requestId } from "../../middlewares/requestId.js";
import routes from "../../routes.js";
import type { AuthUser } from "../../middlewares/auth.js";
import { WhatsAppSendError } from "./whatsapp.provider.js";
import type { SendTemplateMessageInput, WhatsAppProvider } from "./whatsapp.provider.js";
import { MetaCloudApiProvider } from "./whatsapp.meta.provider.js";
import WhatsAppMessagingService from "./whatsapp.messaging.service.js";
import WhatsAppLeadBulkService from "./whatsapp.lead-bulk.service.js";
import WhatsAppService from "./whatsapp.service.js";
import WhatsAppConversationService from "./whatsapp.conversation.service.js";
import { tickLeadBulk } from "./whatsapp.lead-bulk.worker.js";
import { WhatsAppFollowupService, STALE_CLAIM_MS } from "./whatsapp.followup.service.js";
import { DISTRIBUTOR_INFO_TEMPLATE_NAME, DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME, ensureDistributorTemplates } from "./whatsapp.distributor-templates.js";
import { handleWhatsAppWebhook } from "./whatsapp.webhook.handler.js";
import { processWhatsAppWebhookEvent } from "./whatsapp.webhook.processor.js";
import { createWhatsAppWebhookStore } from "./whatsapp.webhook.store.js";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "")) throw new Error("GUARD: this test only runs against the isolated database");

const tag = randomUUID().slice(0, 6);
const APP_SECRET = "test-app-secret";
const leadIds: string[] = [];
const eventIds: string[] = [];
let adminId = "";
let adminToken = "";
let server: Server;
let base = "";
let followupTplId = "";
let infoTplId = "";

interface Fake { provider: WhatsAppProvider; calls: SendTemplateMessageInput[]; failNext: { message: string | null } }
function fakeMeta(): Fake {
  const calls: SendTemplateMessageInput[] = [];
  const failNext = { message: null as string | null };
  const provider: WhatsAppProvider = {
    id: "META",
    sendTemplateMessage: async (input) => {
      calls.push(input);
      if (failNext.message) { const m = failNext.message; failNext.message = null; throw new WhatsAppSendError(m, undefined, false); }
      return { providerMessageId: `wamid-FAKE-${randomUUID()}`, raw: {} };
    },
    verifyWebhook: () => true, parseIncomingWebhook: () => [], parseDeliveryStatusWebhook: () => [],
    listTemplates: async () => ({ supported: false, reason: "n/a" }),
  };
  return { provider, calls, failNext };
}
const messagingFor = (f: Fake) => new WhatsAppMessagingService(prisma, () => null, async () => f.provider);
const metaForWebhook = new MetaCloudApiProvider({ phoneNumberId: "1", businessAccountId: "2", accessToken: "t", appSecret: APP_SECRET, verifyToken: "v", graphApiVersion: "v21.0" });

let phoneSeq = 0;
async function makeLead(firstName: string) {
  const mobile = `+9197${String(10 + Math.floor(Math.random() * 80))}${String(100_000 + phoneSeq++).slice(-6)}`;
  const lead = await prisma.lead.create({ data: { leadNumber: `FU-${tag}-${randomUUID().slice(0, 8)}`, firstName, lastName: "Test", mobile, normalizedMobile: mobile, workingStatus: "RINGING" }, select: { id: true, normalizedMobile: true } });
  leadIds.push(lead.id);
  return { id: lead.id, phone: lead.normalizedMobile! };
}
const setInfoStatus = (status: "DRAFT" | "PENDING" | "APPROVED" | "REJECTED") => prisma.whatsAppTemplate.update({ where: { id: infoTplId }, data: { status } });

/** One real signed Meta delivery of a button tap, through the real handler, store and processor. */
async function tap(from: string, opts: { wamid?: string; payload?: string; text?: string; replyTo?: string; fake: Fake }) {
  const wamid = opts.wamid ?? `wamid.IN-${randomUUID()}`;
  const raw = Buffer.from(JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "WABA", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "918655611701", phone_number_id: "1" }, messages: [{ from: from.replace("+", ""), id: wamid, timestamp: String(Math.floor(Date.now() / 1000)), type: "button", button: { payload: opts.payload ?? "DISTRIBUTOR_INTERESTED", text: opts.text ?? "Yes, I'm Interested" }, ...(opts.replyTo ? { context: { id: opts.replyTo } } : {}) }] } }] }],
  }));
  const signature = `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`;
  const store = createWhatsAppWebhookStore(prisma, "META");
  const scheduled: string[] = [];
  const res = await handleWhatsAppWebhook({ rawBody: raw, headers: { "x-hub-signature-256": signature } }, { provider: metaForWebhook, store, schedule: (id) => void scheduled.push(id) });
  const bad = await handleWhatsAppWebhook({ rawBody: raw, headers: { "x-hub-signature-256": "sha256=deadbeef" } }, { provider: metaForWebhook, store, schedule: () => {} });
  assert.equal(bad.status, 401, "a bad signature is refused");
  const svc = new WhatsAppService(prisma, undefined, undefined, undefined, () => messagingFor(opts.fake));
  for (const id of scheduled) {
    eventIds.push(id);
    await processWhatsAppWebhookEvent(id, { store, provider: metaForWebhook, persist: { message: (m) => svc.recordInboundMessage("META", m), status: (s) => svc.recordStatusUpdate("META", s) } });
  }
  await svc.idle(); // the follow-up runs in the background after the commit
  return { wamid, res };
}

async function call(path: string) {
  const r = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${adminToken}` } });
  return (await r.json()) as any;
}
const runsOf = (leadId: string) => prisma.whatsAppFollowupRun.findMany({ where: { leadId }, orderBy: { createdAt: "asc" } });
const outboundOf = (leadId: string, name: string) => prisma.whatsAppMessage.findMany({ where: { leadId, direction: "OUTBOUND", templateName: name }, orderBy: { createdAt: "asc" } });

before(async () => {
  const existing = await prisma.whatsAppTemplate.count({ where: { name: { in: [DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME, DISTRIBUTOR_INFO_TEMPLATE_NAME] } } });
  if (existing > 0) throw new Error("The distributor templates already exist in this database; this test will not touch them.");
  const admin = await prisma.user.create({ data: { name: `FU admin ${tag}`, username: `fu-${tag}-admin`, role: Role.ADMIN }, select: { id: true } });
  adminId = admin.id;
  adminToken = signToken({ sub: admin.id, role: Role.ADMIN, username: `fu-${tag}-admin` } as never);
  assert.deepEqual((await ensureDistributorTemplates(prisma)).sort(), [DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME, DISTRIBUTOR_INFO_TEMPLATE_NAME].sort());
  followupTplId = (await prisma.whatsAppTemplate.findFirstOrThrow({ where: { name: DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME } })).id;
  infoTplId = (await prisma.whatsAppTemplate.findFirstOrThrow({ where: { name: DISTRIBUTOR_INFO_TEMPLATE_NAME } })).id;
  await prisma.whatsAppTemplate.update({ where: { id: followupTplId }, data: { status: "APPROVED" } }); // the FAKE approval stands in for Meta's; the info template is set per test
  const app = express(); app.use(express.json()); app.use(requestId); app.use("/api", routes); app.use(errorHandler);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  const jobs = await prisma.whatsAppCampaign.findMany({ where: { createdById: adminId }, select: { id: true } });
  await prisma.whatsAppCampaignRecipient.deleteMany({ where: { campaignId: { in: jobs.map((j) => j.id) } } });
  await prisma.whatsAppCampaign.deleteMany({ where: { id: { in: jobs.map((j) => j.id) } } });
  await prisma.whatsAppFollowupRun.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.activity.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.whatsAppMessage.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.whatsAppConversation.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.webhookEvent.deleteMany({ where: { id: { in: eventIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.whatsAppTemplate.deleteMany({ where: { id: { in: [followupTplId, infoTplId] } } });
  await prisma.user.deleteMany({ where: { id: adminId } });
  await prisma.$disconnect();
});

describe("template management", () => {
  it("both templates are prepared as local DRAFTs (never approved, never submitted), and preparing again changes nothing", async () => {
    const rows = await prisma.whatsAppTemplate.findMany({ where: { id: { in: [followupTplId, infoTplId] } } });
    const info = rows.find((r) => r.id === infoTplId)!;
    assert.equal(info.status, "DRAFT");
    assert.equal(info.providerTemplateId, null);
    assert.deepEqual(await ensureDistributorTemplates(prisma), []);
  });
});

describe("the full flow (approved information template)", () => {
  it("first template goes out with its quick-reply payload; the tap sends the information template in the SAME conversation", async () => {
    await setInfoStatus("APPROVED");
    const fake = fakeMeta();
    const lead = await makeLead("Ramesh");
    const admin = { id: adminId, username: `fu-${tag}-admin`, role: Role.ADMIN } as AuthUser;

    // 1. template 1 from All Leads (bulk) - Lead Distributors conversation starts here
    const bulk = new WhatsAppLeadBulkService(prisma, messagingFor(fake));
    await bulk.createJob(admin, { leadIds: [lead.id], templateId: followupTplId, idempotencyKey: `fu-${randomUUID()}` });
    await tickLeadBulk(prisma, { messaging: messagingFor(fake), sleep: async () => {}, intervalMs: 0 });
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]!.templateName, "distributor_followup");
    assert.equal(fake.calls[0]!.languageCode, "hi");
    assert.deepEqual(fake.calls[0]!.params, ["Ramesh Test"]);
    assert.deepEqual(fake.calls[0]!.buttonPayloads, [{ index: 0, payload: "DISTRIBUTOR_INTERESTED" }]);
    const first = (await outboundOf(lead.id, "distributor_followup"))[0]!;
    assert.equal(first.status, "SENT");
    assert.match(first.body!, /^Namashkar Ramesh Test Ji,/);

    // 2. the signed webhook: the distributor taps the button (a reply to template 1's message)
    const { wamid } = await tap(lead.phone, { fake, replyTo: first.providerMessageId! });

    // button response recorded in the same conversation, label + payload kept
    const inbound = await prisma.whatsAppMessage.findFirstOrThrow({ where: { leadId: lead.id, direction: "INBOUND" } });
    assert.equal(inbound.providerMessageId, wamid);
    assert.equal(inbound.messageType, "INTERACTIVE");
    assert.equal(inbound.body, "Yes, I'm Interested");
    assert.deepEqual(inbound.interactive, { kind: "BUTTON_REPLY", text: "Yes, I'm Interested", payload: "DISTRIBUTOR_INTERESTED" });
    assert.equal(await prisma.whatsAppConversation.count({ where: { leadId: lead.id } }), 1, "no duplicate conversation");
    assert.equal(await prisma.activity.count({ where: { leadId: lead.id, type: "WHATSAPP_DISTRIBUTOR_INTERESTED" } }), 1);

    // template 2 sent once, with the lead's name, on Meta's English template, against the same lead
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[1]!.templateName, "distributor_information");
    assert.equal(fake.calls[1]!.languageCode, "en");
    assert.deepEqual(fake.calls[1]!.params, ["Ramesh Test"]);
    assert.equal(fake.calls[1]!.buttonPayloads?.length ?? 0, 0);
    const info = (await outboundOf(lead.id, "distributor_information"))[0]!;
    assert.equal(info.status, "SENT"); // submitted to Meta - not delivered until Meta's status webhook says so
    assert.equal(info.deliveredAt, null);
    assert.match(info.body!, /^Namashkar Ramesh Test Ji,\n\nAayush Herbal Masala ke distributor banne mein interest dikhane ke liye dhanyavaad!/);
    const [run] = await runsOf(lead.id);
    assert.equal(run!.status, "SENT");
    assert.equal(run!.outboundMessageId, info.id);

    // 3. visible in BOTH the Lead Distributors tab and the Inbox, in order, with the button response
    const dist = (await call("/whatsapp/distributors/conversations?page=1&pageSize=50")).data.items.find((i: any) => i.leadId === lead.id);
    assert.ok(dist, "in Lead Distributors");
    assert.equal(dist.lastMessage.templateName, "distributor_information");
    assert.equal(dist.name, "Ramesh Test");
    const inbox = (await call("/whatsapp/conversations?page=1&pageSize=100")).data.items.find((i: any) => i.leadId === lead.id);
    assert.ok(inbox, "in the Inbox");
    const history = (await call(`/whatsapp/messages?leadId=${lead.id}&page=1&pageSize=20`)).data.items as any[];
    const ordered = history.slice().sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
    assert.deepEqual(ordered.map((m) => m.templateName ?? m.template?.name ?? m.interactive?.text), ["distributor_followup", "Yes, I'm Interested", "distributor_information"]);
    assert.deepEqual(ordered[1].interactive, { text: "Yes, I'm Interested", payload: "DISTRIBUTOR_INTERESTED" });

    // 4. status tracking: Meta's own delivery webhook moves it on; acceptance alone never marks it delivered
    const svc = new WhatsAppService(prisma);
    await svc.recordStatusUpdate("META", { providerMessageId: info.providerMessageId!, status: "DELIVERED", timestamp: new Date() });
    assert.equal((await prisma.whatsAppMessage.findUniqueOrThrow({ where: { id: info.id } })).status, "DELIVERED");
    await svc.recordStatusUpdate("META", { providerMessageId: info.providerMessageId!, status: "SENT", timestamp: new Date() });
    assert.equal((await prisma.whatsAppMessage.findUniqueOrThrow({ where: { id: info.id } })).status, "DELIVERED", "a late SENT never moves it backwards");
  });

  it("a duplicate delivery of the same webhook, and a second tap on the button, never send the information twice", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Suresh");
    const wamid = `wamid.IN-${randomUUID()}`;
    await tap(lead.phone, { fake, wamid });
    await tap(lead.phone, { fake, wamid }); // the very same message id delivered again (new delivery body is identical -> duplicate event, and even a re-processed one is dropped by message id)
    assert.equal(fake.calls.length, 1);
    assert.equal((await runsOf(lead.id)).length, 1);
    // a different message id (the distributor taps again): recorded, but the information is not sent again
    await tap(lead.phone, { fake });
    assert.equal(fake.calls.length, 1);
    assert.equal(await prisma.whatsAppMessage.count({ where: { leadId: lead.id, direction: "INBOUND" } }), 2);
    const runs = await runsOf(lead.id);
    assert.deepEqual(runs.map((r) => r.status), ["SENT", "SKIPPED"]);
    assert.match(runs[1]!.reason!, /already sent/);
    assert.equal((await outboundOf(lead.id, "distributor_information")).length, 1);
  });

  it("a tap from a number with no conversation yet reuses the lead (never a duplicate lead or conversation)", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Mahesh");
    await tap(lead.phone, { fake });
    assert.equal(await prisma.lead.count({ where: { normalizedMobile: lead.phone } }), 1);
    assert.equal(await prisma.whatsAppConversation.count({ where: { leadId: lead.id } }), 1);
  });

  it("other buttons and plain replies start no follow-up", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Other");
    await tap(lead.phone, { fake, payload: "SOMETHING_ELSE", text: "No thanks" });
    assert.equal(fake.calls.length, 0);
    assert.equal((await runsOf(lead.id)).length, 0);
    assert.equal(await prisma.whatsAppMessage.count({ where: { leadId: lead.id, direction: "INBOUND" } }), 1);
  });
});

describe("template not approved", () => {
  for (const status of ["DRAFT", "PENDING", "REJECTED"] as const) {
    it(`${status}: blocked with a visible reason, nothing sent, never retried - not even after approval`, async () => {
      await setInfoStatus(status);
      const fake = fakeMeta();
      const lead = await makeLead(`Blocked${status}`);
      await tap(lead.phone, { fake });
      assert.equal(fake.calls.length, 0);
      const [run] = await runsOf(lead.id);
      assert.equal(run!.status, "BLOCKED");
      assert.match(run!.reason!, /distributor_information/);
      assert.match(run!.reason!, /not sent/i);
      assert.equal(await prisma.activity.count({ where: { leadId: lead.id, type: "WHATSAPP_FOLLOWUP_BLOCKED" } }), 1);
      // visible in the CRM: the conversation detail reports it, and the interest itself is still recorded
      const admin = { id: adminId, username: "x", role: Role.ADMIN } as AuthUser;
      const detail = await new WhatsAppConversationService(prisma).getConversationDetail(admin, lead.id);
      assert.equal(detail.followup?.status, "BLOCKED");
      assert.equal(detail.followup?.reason, run!.reason);
      // ...and so does the detail the Inbox actually loads (GET /whatsapp/conversations/:leadId calls viewConversationDetail, a different method)
      const viewed = await new WhatsAppConversationService(prisma).viewConversationDetail(admin, lead.id);
      assert.equal(viewed.followup?.status, "BLOCKED");
      assert.equal(viewed.followup?.reason, run!.reason);
      const overHttp = await call(`/whatsapp/conversations/${lead.id}`);
      assert.equal(overHttp.data.followup.status, "BLOCKED");
      assert.equal(await prisma.activity.count({ where: { leadId: lead.id, type: "WHATSAPP_DISTRIBUTOR_INTERESTED" } }), 1);
      // approval arrives later: the sweeper does NOT send it
      await setInfoStatus("APPROVED");
      await new WhatsAppFollowupService(prisma, messagingFor(fake)).resumePending();
      assert.equal(fake.calls.length, 0);
      assert.equal((await runsOf(lead.id))[0]!.status, "BLOCKED");
    });
  }

  it("a missing information template is reported as blocked too", async () => {
    await prisma.whatsAppTemplate.update({ where: { id: infoTplId }, data: { name: `renamed_${tag}` } });
    try {
      const fake = fakeMeta();
      const lead = await makeLead("NoTemplate");
      await tap(lead.phone, { fake });
      const [run] = await runsOf(lead.id);
      assert.equal(run!.status, "BLOCKED");
      assert.match(run!.reason!, /does not exist/);
    } finally {
      await prisma.whatsAppTemplate.update({ where: { id: infoTplId }, data: { name: DISTRIBUTOR_INFO_TEMPLATE_NAME } });
    }
  });
});

describe("reliability", () => {
  it("a run recorded but never tried (process stopped) is resumed once; concurrent workers still send once", async () => {
    await setInfoStatus("APPROVED");
    const fake = fakeMeta();
    const lead = await makeLead("Resume");
    const msg = await prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid.IN-${randomUUID()}`, direction: "INBOUND", messageType: "INTERACTIVE", status: "RECEIVED", leadId: lead.id, normalizedContact: lead.phone, body: "Yes, I'm Interested" } });
    const run = await prisma.whatsAppFollowupRun.create({ data: { flow: "DISTRIBUTOR_INFO", leadId: lead.id, triggerMessageId: msg.id, templateName: DISTRIBUTOR_INFO_TEMPLATE_NAME } });
    const a = new WhatsAppFollowupService(prisma, messagingFor(fake));
    const b = new WhatsAppFollowupService(prisma, messagingFor(fake));
    const outcomes = await Promise.all([a.processRun(run.id), b.processRun(run.id), a.resumePending(), b.resumePending()]);
    assert.equal(fake.calls.length, 1, "exactly one send");
    assert.ok(outcomes.slice(0, 2).some((o) => (o as any).status === "SENT"));
    assert.equal((await runsOf(lead.id))[0]!.status, "SENT");
    await a.resumePending(); // a restart finds nothing left to do
    assert.equal(fake.calls.length, 1);
  });

  it("Meta accepted the message but saving it failed: the run is settled later from the log and NEVER re-sent", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Crash");
    const msg = await prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid.IN-${randomUUID()}`, direction: "INBOUND", messageType: "INTERACTIVE", status: "RECEIVED", leadId: lead.id, normalizedContact: lead.phone, body: "Yes, I'm Interested" } });
    const run = await prisma.whatsAppFollowupRun.create({ data: { flow: "DISTRIBUTOR_INFO", leadId: lead.id, triggerMessageId: msg.id, templateName: DISTRIBUTOR_INFO_TEMPLATE_NAME } });
    // messaging that reaches Meta (the fake provider is called) and then dies before the message row is saved
    const dying = { sendTemplateAsAutomation: async () => { await fake.provider.sendTemplateMessage({ to: lead.phone, templateName: "distributor_information", params: ["x"] }); throw new Error("database connection lost"); } } as unknown as WhatsAppMessagingService;
    const t0 = new Date();
    const first = await new WhatsAppFollowupService(prisma, dying, () => t0).processRun(run.id);
    assert.equal(first.status, "FAILED");
    assert.equal((await runsOf(lead.id))[0]!.status, "CLAIMED", "left for recovery, not retried");
    // before the claim is stale nothing changes; after it, the outcome is unknown and is reported, not repeated
    const early = new WhatsAppFollowupService(prisma, messagingFor(fake), () => new Date(t0.getTime() + 1000));
    assert.equal(await early.recoverStale(), 0);
    const late = new WhatsAppFollowupService(prisma, messagingFor(fake), () => new Date(t0.getTime() + STALE_CLAIM_MS + 1000));
    assert.equal(await late.recoverStale(), 1);
    await late.resumePending();
    assert.equal(fake.calls.length, 1, "Meta was called exactly once");
    const [settled] = await runsOf(lead.id);
    assert.equal(settled!.status, "FAILED");
    assert.match(settled!.reason!, /outcome is unknown/);
  });

  it("an interrupted run whose message WAS saved is settled as SENT from the log, without sending again", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Saved");
    const msg = await prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid.IN-${randomUUID()}`, direction: "INBOUND", messageType: "INTERACTIVE", status: "RECEIVED", leadId: lead.id, normalizedContact: lead.phone } });
    const claimedAt = new Date(Date.now() - 10 * 60_000);
    const run = await prisma.whatsAppFollowupRun.create({ data: { flow: "DISTRIBUTOR_INFO", leadId: lead.id, triggerMessageId: msg.id, templateName: DISTRIBUTOR_INFO_TEMPLATE_NAME, status: "CLAIMED", claimedAt } });
    const out = await prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid.OUT-${randomUUID()}`, direction: "OUTBOUND", messageType: "TEMPLATE", status: "DELIVERED", leadId: lead.id, templateId: infoTplId, templateName: DISTRIBUTOR_INFO_TEMPLATE_NAME, body: "x", createdAt: new Date(claimedAt.getTime() + 1000) } });
    assert.equal(await new WhatsAppFollowupService(prisma, messagingFor(fake)).recoverStale(), 1);
    const [settled] = await runsOf(lead.id);
    assert.equal(settled!.status, "SENT");
    assert.equal(settled!.outboundMessageId, out.id);
    assert.equal(fake.calls.length, 0);
    void run;
  });

  it("Meta refusing the send marks the message and run FAILED (reason kept) and is not retried", async () => {
    const fake = fakeMeta();
    fake.failNext.message = "Meta Cloud API rejected the template message (HTTP 400): parameter format mismatch";
    const lead = await makeLead("Refused");
    await tap(lead.phone, { fake });
    const [run] = await runsOf(lead.id);
    assert.equal(run!.status, "FAILED");
    assert.match(run!.reason!, /rejected the template message/);
    const out = (await outboundOf(lead.id, "distributor_information"))[0]!;
    assert.equal(out.status, "FAILED");
    await new WhatsAppFollowupService(prisma, messagingFor(fake)).resumePending();
    assert.equal(fake.calls.length, 1, "never retried");
  });
});
