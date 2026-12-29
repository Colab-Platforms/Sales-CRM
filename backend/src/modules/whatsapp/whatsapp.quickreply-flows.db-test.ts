// Digital growth offer quick-reply automation, end to end on real tables (isolated crm_iso only). Meta is a FAKE provider: nothing is ever sent, nothing is submitted to Meta.
// Flow: bulk-send digital_growth_offer_1 -> signed Meta webhook with a button tap -> exactly the matching confirmation template is sent -> (demo) the customer's name + number reply is saved.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import type { AuthUser } from "../../middlewares/auth.js";
import { WhatsAppSendError } from "./whatsapp.provider.js";
import type { SendTemplateMessageInput, WhatsAppProvider } from "./whatsapp.provider.js";
import { MetaCloudApiProvider } from "./whatsapp.meta.provider.js";
import WhatsAppMessagingService from "./whatsapp.messaging.service.js";
import WhatsAppLeadBulkService from "./whatsapp.lead-bulk.service.js";
import WhatsAppService from "./whatsapp.service.js";
import { tickLeadBulk } from "./whatsapp.lead-bulk.worker.js";
import { WhatsAppFollowupService, STALE_CLAIM_MS } from "./whatsapp.followup.service.js";
import { DIGITAL_GROWTH_TEMPLATE_NAME, FLOW_DEMO, FLOW_REGISTRATION } from "./whatsapp.quickreply-flows.js";
import { handleWhatsAppWebhook } from "./whatsapp.webhook.handler.js";
import { processWhatsAppWebhookEvent } from "./whatsapp.webhook.processor.js";
import { createWhatsAppWebhookStore } from "./whatsapp.webhook.store.js";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "")) throw new Error("GUARD: this test only runs against the isolated database");

const REG = "registration_confirmation";
const DEMO = "free_demo_confirmation";
const tag = randomUUID().slice(0, 6);
const APP_SECRET = "test-app-secret";
const leadIds: string[] = [];
const userIds: string[] = [];
const eventIds: string[] = [];
const tplIds: Record<string, string> = {};
let adminId = "";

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
async function makeLead(firstName: string, ownerId: string | null = null) {
  const mobile = `+9196${String(10 + Math.floor(Math.random() * 80))}${String(100_000 + phoneSeq++).slice(-6)}`;
  const lead = await prisma.lead.create({ data: { leadNumber: `QR-${tag}-${randomUUID().slice(0, 8)}`, firstName, lastName: firstName === mobile ? null : "Test", mobile, normalizedMobile: mobile, workingStatus: "RINGING", ownerId }, select: { id: true, normalizedMobile: true } });
  leadIds.push(lead.id);
  return { id: lead.id, phone: lead.normalizedMobile! };
}

/** One real signed Meta delivery (a button tap or a text), through the real handler, store and processor. */
async function deliver(from: string, message: Record<string, unknown>, fake: Fake, wamid = `wamid.IN-${randomUUID()}`) {
  const raw = Buffer.from(JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "WABA", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "918655611701", phone_number_id: "1" }, messages: [{ from: from.replace("+", ""), id: wamid, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }],
  }));
  const signature = `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`;
  const store = createWhatsAppWebhookStore(prisma, "META");
  const scheduled: string[] = [];
  await handleWhatsAppWebhook({ rawBody: raw, headers: { "x-hub-signature-256": signature } }, { provider: metaForWebhook, store, schedule: (id) => void scheduled.push(id) });
  const svc = new WhatsAppService(prisma, undefined, undefined, undefined, () => messagingFor(fake));
  for (const id of scheduled) {
    eventIds.push(id);
    await processWhatsAppWebhookEvent(id, { store, provider: metaForWebhook, persist: { message: (m) => svc.recordInboundMessage("META", m), status: (s) => svc.recordStatusUpdate("META", s) } });
  }
  await svc.idle(); // the confirmation is sent in the background after the commit
  return { wamid, svc };
}
const tapButton = (from: string, fake: Fake, o: { text: string; payload: string; replyTo?: string; wamid?: string }) =>
  deliver(from, { type: "button", button: { text: o.text, payload: o.payload }, ...(o.replyTo ? { context: { id: o.replyTo } } : {}) }, fake, o.wamid);
const sendText = (from: string, fake: Fake, body: string) => deliver(from, { type: "text", text: { body } }, fake);

const REGISTER = { text: "Register to Confirm", payload: "REGISTER_TO_CONFIRM" };
const BOOK = { text: "Book a Free Demo", payload: "BOOK_FREE_DEMO" };
const runsOf = (leadId: string) => prisma.whatsAppFollowupRun.findMany({ where: { leadId }, orderBy: { createdAt: "asc" } });
const outboundOf = (leadId: string, name: string) => prisma.whatsAppMessage.findMany({ where: { leadId, direction: "OUTBOUND", templateName: name }, orderBy: { createdAt: "asc" } });
const setStatus = (name: string, status: "DRAFT" | "PENDING" | "APPROVED") => prisma.whatsAppTemplate.update({ where: { id: tplIds[name]! }, data: { status } });
const namesSent = (f: Fake) => f.calls.map((c) => c.templateName);

/** The offer template goes out through the real bulk path, so the button payloads sent with it are the real ones. Returns the offer's Meta message id. */
async function sendOffer(leadId: string, fake: Fake) {
  const admin = { id: adminId, username: `qr-${tag}-admin`, role: Role.ADMIN } as AuthUser;
  const bulk = new WhatsAppLeadBulkService(prisma, messagingFor(fake));
  await bulk.createJob(admin, { leadIds: [leadId], templateId: tplIds[DIGITAL_GROWTH_TEMPLATE_NAME]!, idempotencyKey: `qr-${randomUUID()}` });
  await tickLeadBulk(prisma, { messaging: messagingFor(fake), sleep: async () => {}, intervalMs: 0 });
  return (await outboundOf(leadId, DIGITAL_GROWTH_TEMPLATE_NAME))[0]!.providerMessageId!;
}

before(async () => {
  const existing = await prisma.whatsAppTemplate.count({ where: { name: { in: [DIGITAL_GROWTH_TEMPLATE_NAME, REG, DEMO] } } });
  if (existing > 0) throw new Error("These templates already exist in this database; this test will not touch them.");
  adminId = (await prisma.user.create({ data: { name: `QR admin ${tag}`, username: `qr-${tag}-admin`, role: Role.ADMIN }, select: { id: true } })).id;
  userIds.push(adminId);
  // Local APPROVED stand-ins for the Meta-approved templates (the offer has the two quick-reply buttons with NO stored payload, like a template made in Meta's console).
  const offer = { buttons: [{ type: "QUICK_REPLY", text: "Register to Confirm" }, { type: "QUICK_REPLY", text: "Book a Free Demo" }] };
  for (const [name, body, components] of [[DIGITAL_GROWTH_TEMPLATE_NAME, "Grow your business digitally.", offer], [REG, "Your registration is received. Our team will contact you.", {}], [DEMO, "Free demo package Rs 4,999. Please reply with your name and contact number.", {}]] as const) {
    tplIds[name] = (await prisma.whatsAppTemplate.create({ data: { name, provider: "META", language: "en", category: "MARKETING", body, variables: [], components: components as never, status: "APPROVED" }, select: { id: true } })).id;
  }
});

after(async () => {
  const jobs = await prisma.whatsAppCampaign.findMany({ where: { createdById: adminId }, select: { id: true } });
  await prisma.whatsAppCampaignRecipient.deleteMany({ where: { campaignId: { in: jobs.map((j) => j.id) } } });
  await prisma.whatsAppCampaign.deleteMany({ where: { id: { in: jobs.map((j) => j.id) } } });
  await prisma.whatsAppFollowupRun.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.task.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.activity.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.whatsAppMessage.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.whatsAppConversation.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.webhookEvent.deleteMany({ where: { id: { in: eventIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.whatsAppTemplate.deleteMany({ where: { id: { in: Object.values(tplIds) } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("Register to Confirm", () => {
  it("sends ONLY registration_confirmation, records Registration Interested, creates no demo task", async () => {
    const fake = fakeMeta();
    const owner = (await prisma.user.create({ data: { name: `QR rep ${tag}`, username: `qr-${tag}-rep1`, role: Role.SALESPERSON }, select: { id: true } })).id; userIds.push(owner);
    const lead = await makeLead("Anil", owner);
    const offerId = await sendOffer(lead.id, fake);
    assert.deepEqual(fake.calls[0]!.buttonPayloads, [{ index: 0, payload: "REGISTER_TO_CONFIRM" }, { index: 1, payload: "BOOK_FREE_DEMO" }]);

    await tapButton(lead.phone, fake, { ...REGISTER, replyTo: offerId });
    assert.deepEqual(namesSent(fake), [DIGITAL_GROWTH_TEMPLATE_NAME, REG], "exactly one confirmation, and it is the registration one");
    assert.equal(fake.calls[1]!.to, lead.phone, "to the customer's own number");
    assert.equal(fake.calls[1]!.languageCode, "en");
    const [run] = await runsOf(lead.id);
    assert.equal(run!.flow, FLOW_REGISTRATION);
    assert.equal(run!.status, "SENT");
    const msg = (await outboundOf(lead.id, REG))[0]!;
    assert.equal(msg.status, "SENT");
    assert.equal(run!.outboundMessageId, msg.id);
    assert.equal((await outboundOf(lead.id, DEMO)).length, 0);
    const inbound = await prisma.whatsAppMessage.findFirstOrThrow({ where: { leadId: lead.id, direction: "INBOUND" } });
    assert.deepEqual(inbound.interactive, { kind: "BUTTON_REPLY", text: "Register to Confirm", payload: "REGISTER_TO_CONFIRM" });
    const note = await prisma.activity.findFirstOrThrow({ where: { leadId: lead.id, title: "Registration Interested" } });
    assert.equal(note.referenceId, inbound.id);
    assert.equal(await prisma.task.count({ where: { leadId: lead.id } }), 0);
    assert.equal(await prisma.activity.count({ where: { leadId: lead.id, type: "WHATSAPP_MESSAGE_SENT", referenceId: msg.id } }), 1);
  });
});

describe("Book a Free Demo", () => {
  it("sends ONLY free_demo_confirmation, records Demo Requested, assigns a task to the lead owner", async () => {
    const fake = fakeMeta();
    const owner = (await prisma.user.create({ data: { name: `QR rep ${tag}`, username: `qr-${tag}-rep2`, role: Role.SALESPERSON }, select: { id: true } })).id; userIds.push(owner);
    const lead = await makeLead("Bina", owner);
    const offerId = await sendOffer(lead.id, fake);
    await tapButton(lead.phone, fake, { ...BOOK, replyTo: offerId });
    assert.deepEqual(namesSent(fake), [DIGITAL_GROWTH_TEMPLATE_NAME, DEMO]);
    assert.equal((await runsOf(lead.id))[0]!.flow, FLOW_DEMO);
    assert.equal((await runsOf(lead.id))[0]!.status, "SENT");
    assert.equal((await outboundOf(lead.id, REG)).length, 0);
    assert.equal(await prisma.activity.count({ where: { leadId: lead.id, title: "Demo Requested" } }), 1);
    const tasks = await prisma.task.findMany({ where: { leadId: lead.id } });
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.assignedToId, owner);
    assert.equal(tasks[0]!.status, "PENDING");
    assert.match(tasks[0]!.title, /Coordinate free demo/);
  });

  it("a lead with no owner and no manager gets no task (and nothing breaks)", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Chitra");
    await tapButton(lead.phone, fake, { ...BOOK, replyTo: await sendOffer(lead.id, fake) });
    assert.deepEqual(namesSent(fake), [DIGITAL_GROWTH_TEMPLATE_NAME, DEMO]);
    assert.equal(await prisma.task.count({ where: { leadId: lead.id } }), 0);
  });

  it("captures the customer's name and number once, on the lead, the timeline and the task", async () => {
    const fake = fakeMeta();
    const owner = (await prisma.user.create({ data: { name: `QR rep ${tag}`, username: `qr-${tag}-rep3`, role: Role.SALESPERSON }, select: { id: true } })).id; userIds.push(owner);
    const base = await makeLead("x", owner);
    await prisma.lead.update({ where: { id: base.id }, data: { firstName: base.phone, lastName: null } }); // a lead the inbox made from the bare number
    await tapButton(base.phone, fake, { ...BOOK, replyTo: await sendOffer(base.id, fake) });

    await sendText(base.phone, fake, "ok thanks");
    assert.equal(await prisma.activity.count({ where: { leadId: base.id, title: "Free demo details received" } }), 0, "a reply without a number is not details");

    await sendText(base.phone, fake, "Name: Ravi Kumar\nContact: +91 98765 43210");
    const saved = await prisma.activity.findMany({ where: { leadId: base.id, title: "Free demo details received" } });
    assert.equal(saved.length, 1);
    assert.deepEqual((saved[0]!.metadata as any).contact, "9876543210");
    assert.equal((saved[0]!.metadata as any).name, "Ravi Kumar");
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: base.id }, select: { firstName: true, lastName: true } });
    assert.deepEqual([lead.firstName, lead.lastName], ["Ravi", "Kumar"]);
    const task = await prisma.task.findFirstOrThrow({ where: { leadId: base.id } });
    assert.match(task.description!, /Ravi Kumar/);
    assert.match(task.description!, /9876543210/);

    await sendText(base.phone, fake, "Another Person 9123456789"); // a later message never overwrites the saved details
    assert.equal(await prisma.activity.count({ where: { leadId: base.id, title: "Free demo details received" } }), 1);
    assert.deepEqual(namesSent(fake), [DIGITAL_GROWTH_TEMPLATE_NAME, DEMO], "no further template sent by the replies");
  });

  it("a named lead is not renamed, and details without a demo request are not captured", async () => {
    const fake = fakeMeta();
    const named = await makeLead("Deepa");
    await tapButton(named.phone, fake, { ...BOOK, replyTo: await sendOffer(named.id, fake) });
    await sendText(named.phone, fake, "Someone Else 9876501234");
    assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: named.id } })).firstName, "Deepa");
    assert.equal(await prisma.activity.count({ where: { leadId: named.id, title: "Free demo details received" } }), 1);

    const none = await makeLead("Esha");
    await sendText(none.phone, fake, "Esha 9876501235");
    assert.equal(await prisma.activity.count({ where: { leadId: none.id, title: "Free demo details received" } }), 0);
  });
});

describe("duplicates and repeated clicks", () => {
  it("the same webhook delivered twice sends once and records once", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Farhan");
    const offerId = await sendOffer(lead.id, fake);
    const wamid = `wamid.IN-${randomUUID()}`;
    await tapButton(lead.phone, fake, { ...REGISTER, replyTo: offerId, wamid });
    await tapButton(lead.phone, fake, { ...REGISTER, replyTo: offerId, wamid });
    assert.deepEqual(namesSent(fake), [DIGITAL_GROWTH_TEMPLATE_NAME, REG]);
    assert.equal((await runsOf(lead.id)).length, 1);
    assert.equal(await prisma.activity.count({ where: { leadId: lead.id, title: "Registration Interested" } }), 1);
    assert.equal(await prisma.whatsAppMessage.count({ where: { leadId: lead.id, direction: "INBOUND" } }), 1);
  });

  it("tapping the same button again sends nothing more; tapping the other button sends only the other template", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Gita");
    const offerId = await sendOffer(lead.id, fake);
    await tapButton(lead.phone, fake, { ...REGISTER, replyTo: offerId });
    await tapButton(lead.phone, fake, { ...REGISTER, replyTo: offerId });
    assert.deepEqual(namesSent(fake), [DIGITAL_GROWTH_TEMPLATE_NAME, REG]);
    const runs = await runsOf(lead.id);
    assert.deepEqual(runs.map((r) => r.status), ["SENT", "SKIPPED"]);
    await tapButton(lead.phone, fake, { ...BOOK, replyTo: offerId });
    assert.deepEqual(namesSent(fake), [DIGITAL_GROWTH_TEMPLATE_NAME, REG, DEMO]);
  });

  it("a tap whose payload is Meta's label (no payload sent) is recognised only as a reply to the offer", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Hari");
    const offerId = await sendOffer(lead.id, fake);
    await tapButton(lead.phone, fake, { text: "Book a Free Demo", payload: "Book a Free Demo", replyTo: offerId });
    assert.deepEqual(namesSent(fake), [DIGITAL_GROWTH_TEMPLATE_NAME, DEMO]);
    const stray = await makeLead("Indu");
    await tapButton(stray.phone, fake, { text: "Book a Free Demo", payload: "Book a Free Demo" }); // not a reply to our offer
    assert.equal(namesSent(fake).length, 2);
    assert.equal((await runsOf(stray.id)).length, 0);
  });
});

describe("failures and restarts", () => {
  it("a failed send is recorded as FAILED with Meta's error, is not retried, and the selection is still saved", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Jay");
    const offerId = await sendOffer(lead.id, fake);
    fake.failNext.message = "Meta rejected the template message (HTTP 400)";
    await tapButton(lead.phone, fake, { ...REGISTER, replyTo: offerId });
    const [run] = await runsOf(lead.id);
    assert.equal(run!.status, "FAILED");
    assert.match(run!.reason!, /rejected/);
    const msg = (await outboundOf(lead.id, REG))[0]!;
    assert.equal(msg.status, "FAILED");
    assert.match(msg.errorMessage!, /rejected/);
    assert.equal(await prisma.activity.count({ where: { leadId: lead.id, type: "WHATSAPP_FAILED", referenceId: msg.id } }), 1);
    assert.equal(await prisma.activity.count({ where: { leadId: lead.id, title: "Registration Interested" } }), 1);
    const svc = new WhatsAppFollowupService(prisma, messagingFor(fake));
    await svc.resumePending(); await svc.recoverStale();
    assert.equal(namesSent(fake).filter((n) => n === REG).length, 1, "never retried automatically");
  });

  it("a template that is not approved blocks the send, shows why, and is not sent later on approval", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Kiran");
    const offerId = await sendOffer(lead.id, fake);
    await setStatus(DEMO, "PENDING");
    try {
      await tapButton(lead.phone, fake, { ...BOOK, replyTo: offerId });
      assert.deepEqual(namesSent(fake), [DIGITAL_GROWTH_TEMPLATE_NAME]);
      const [run] = await runsOf(lead.id);
      assert.equal(run!.status, "BLOCKED");
      assert.match(run!.reason!, /free demo confirmation was not sent/);
      assert.equal(await prisma.activity.count({ where: { leadId: lead.id, type: "WHATSAPP_FOLLOWUP_BLOCKED" } }), 1);
      await setStatus(DEMO, "APPROVED");
      await new WhatsAppFollowupService(prisma, messagingFor(fake)).resumePending();
      assert.equal(namesSent(fake).length, 1);
    } finally { await setStatus(DEMO, "APPROVED"); }
  });

  it("restart: a tap saved but not yet sent is sent exactly once by the sweeper, by two processes at once", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Lata");
    const msg = await prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid.IN-${randomUUID()}`, direction: "INBOUND", messageType: "INTERACTIVE", status: "RECEIVED", leadId: lead.id, fromNumber: lead.phone, normalizedContact: lead.phone } });
    await prisma.whatsAppFollowupRun.create({ data: { flow: FLOW_REGISTRATION, leadId: lead.id, triggerMessageId: msg.id, templateName: REG } });
    const a = new WhatsAppFollowupService(prisma, messagingFor(fake));
    const b = new WhatsAppFollowupService(prisma, messagingFor(fake));
    await Promise.all([a.resumePending(), b.resumePending()]);
    await a.resumePending();
    assert.deepEqual(namesSent(fake), [REG]);
    assert.equal((await runsOf(lead.id))[0]!.status, "SENT");
  });

  it("restart: a send interrupted mid-way is settled from the log and never sent a second time", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Manu");
    const msg = await prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid.IN-${randomUUID()}`, direction: "INBOUND", messageType: "INTERACTIVE", status: "RECEIVED", leadId: lead.id, fromNumber: lead.phone, normalizedContact: lead.phone } });
    const claimedAt = new Date(Date.now() - STALE_CLAIM_MS - 60_000);
    await prisma.whatsAppFollowupRun.create({ data: { flow: FLOW_DEMO, leadId: lead.id, triggerMessageId: msg.id, templateName: DEMO, status: "CLAIMED", claimedAt } });
    const out = await prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid.OUT-${randomUUID()}`, direction: "OUTBOUND", messageType: "TEMPLATE", status: "SENT", leadId: lead.id, templateId: tplIds[DEMO]!, templateName: DEMO, body: "x", createdAt: new Date(claimedAt.getTime() + 1000) } });
    const svc = new WhatsAppFollowupService(prisma, messagingFor(fake));
    assert.equal(await svc.recoverStale(), 1);
    await svc.resumePending();
    assert.equal(fake.calls.length, 0, "Meta was not called again");
    const [run] = await runsOf(lead.id);
    assert.equal(run!.status, "SENT");
    assert.equal(run!.outboundMessageId, out.id);
  });
});

describe("message status", () => {
  it("Meta's delivered and read webhooks update the confirmation's status and timeline", async () => {
    const fake = fakeMeta();
    const lead = await makeLead("Nita");
    await tapButton(lead.phone, fake, { ...REGISTER, replyTo: await sendOffer(lead.id, fake) });
    const msg = (await outboundOf(lead.id, REG))[0]!;
    const svc = new WhatsAppService(prisma, undefined, undefined, undefined, () => messagingFor(fake));
    await svc.recordStatusUpdate("META", { providerMessageId: msg.providerMessageId!, status: "DELIVERED", timestamp: new Date() } as never);
    await svc.recordStatusUpdate("META", { providerMessageId: msg.providerMessageId!, status: "READ", timestamp: new Date() } as never);
    const after = await prisma.whatsAppMessage.findUniqueOrThrow({ where: { id: msg.id } });
    assert.equal(after.status, "READ");
    assert.ok(after.deliveredAt && after.readAt);
    assert.equal(await prisma.activity.count({ where: { leadId: lead.id, type: { in: ["WHATSAPP_DELIVERED", "WHATSAPP_READ"] } } }), 2);
  });
});
