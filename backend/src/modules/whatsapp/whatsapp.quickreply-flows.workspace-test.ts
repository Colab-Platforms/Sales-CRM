// The digital growth offer works the same from both sides of the CRM: a tap on one of its two buttons is answered with the matching template, on the side that sent the offer.
// Meta is replaced at the network edge only, so the real bulk send, webhook and automatic reply run.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import type { PrismaClient } from "../../../generated/prisma/client.js";
import type { Workspace } from "../workspace/workspace.context.js";
import { query, startWorkspaceDatabase } from "../workspace/workspace.testkit.js";

const database = await startWorkspaceDatabase();
Object.assign(process.env, { AI_PROVIDER: "none" });
const SIDES: Workspace[] = ["main", "ai_adoption"];
const PHONE = "+919876543210";
const APP_SECRET = "app-secret";
const OFFER = "digital_growth_offer_1";
const BUTTONS = { register: { text: "Register to Confirm", payload: "REGISTER_TO_CONFIRM" }, demo: { text: "Book a Free Demo", payload: "BOOK_FREE_DEMO" } };

const sent: { id: string; template: string; payloads: string[] }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
  assert.match(url, /^https:\/\/graph\.facebook\.com\//, `unexpected request to ${url}`);
  const { template } = JSON.parse(String(init?.body));
  const id = `wamid.${randomUUID()}`;
  const payloads = (template.components ?? []).flatMap((c: { type: string; parameters: { payload?: string }[] }) => (c.type === "button" ? c.parameters.map((p) => p.payload) : []));
  sent.push({ id, template: template.name, payloads });
  return Response.json({ messages: [{ id }] });
};

const { runInWorkspace } = await import("../workspace/workspace.context.js");
const { createDatabaseClient, mainClient, setAiAdoptionClient } = await import("../workspace/workspace.clients.js");
const { prisma } = await import("../../lib/prisma.js");
const { encryptJson } = await import("../../utils/crypto.js");
const { tickLeadBulk } = await import("./whatsapp.lead-bulk.worker.js");
const { sweepFollowups } = await import("./whatsapp.followup.service.js");
const { drainWhatsAppBackgroundWork } = await import("./whatsapp.service.js");
const { default: metaWebhookRoutes } = await import("./whatsapp.meta.webhook.routes.js");

let ai: PrismaClient;
let server: Server;
const users = {} as Record<Workspace, string>;
const on = <T>(side: Workspace, work: () => PromiseLike<T>) => runInWorkspace(side, async () => work());

before(async () => {
  ai = createDatabaseClient(database.aiUrl, { schema: "ai_adoption" });
  setAiAdoptionClient(ai);
  for (const side of SIDES) users[side] = (await on(side, () => prisma.user.create({ data: { name: side, username: `${side}_admin`, role: "ADMIN" } }))).id;
  await mainClient.whatsAppConfig.create({ data: { phoneNumberId: "MAIN-PHONE-ID", businessAccountId: "WABA", isActive: true, credentials: encryptJson({ accessToken: "t", appSecret: APP_SECRET, verifyToken: "v" }) } });
  server = express().use("/hook", express.raw({ type: "*/*" }), metaWebhookRoutes).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
});
beforeEach(async () => {
  sent.length = 0;
  await query(database.adminUrl, ["public", "ai_adoption"].map((s) => `TRUNCATE ${s}.leads, ${s}.sources, ${s}.whatsapp_messages, ${s}.whatsapp_campaigns, ${s}.whatsapp_templates, ${s}.webhook_events, ${s}.whatsapp_followup_runs CASCADE`).join(";"));
});
after(async () => {
  globalThis.fetch = realFetch;
  await drainWhatsAppBackgroundWork();
  server?.closeAllConnections();
  server?.close();
  await mainClient.$disconnect();
  await ai.$disconnect();
  await database.stop();
});

/** The offer, sent to one lead by a real bulk send of this side. */
async function sendOffer(side: Workspace) {
  return on(side, async () => {
    const source = await prisma.source.create({ data: { name: "S", type: "CSV", status: "ACTIVE" } });
    const lead = await prisma.lead.create({ data: { leadNumber: randomUUID().slice(0, 12), firstName: "Asha", mobile: PHONE, normalizedMobile: PHONE, sourceId: source.id, ownerId: users[side] } });
    const template = (name: string, buttons: object[] = []) =>
      prisma.whatsAppTemplate.create({ data: { name, provider: "META", language: "en", category: "MARKETING", body: name, variables: [], status: "APPROVED", components: (buttons.length > 0 ? { buttons } : {}) as never } });
    const offer = await template(OFFER, Object.values(BUTTONS).map(({ text }) => ({ type: "QUICK_REPLY", text })));
    await template("registration_confirmation");
    await template("free_demo_confirmation");
    await prisma.whatsAppCampaign.create({ data: { name: "offer", kind: "LEAD_BULK", status: "RUNNING", templateId: offer.id, createdById: users[side], filters: {}, config: { manualValues: {} }, recipientCount: 1, recipients: { create: [{ leadId: lead.id }] } } });
    await tickLeadBulk();
    return lead;
  });
}

/** Something the customer sends, delivered the way Meta delivers it. */
async function customerSends(message: object) {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "WABA", time: Math.random(), changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "911", phone_number_id: "MAIN-PHONE-ID" }, messages: [{ id: `wamid.${randomUUID()}`, from: PHONE.slice(1), timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }] });
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(body).digest("hex")}` } });
  assert.equal(response.status, 200);
  for (let i = 0; i < 100 && (await mainClient.webhookEvent.count({ where: { status: { not: "PROCESSED" } } })) > 0; i++) await new Promise((done) => setTimeout(done, 50));
  assert.equal(await mainClient.webhookEvent.count({ where: { status: { not: "PROCESSED" } } }), 0);
  await drainWhatsAppBackgroundWork();
}
const tap = (button: { text: string; payload: string }) => customerSends({ type: "button", button, context: { from: "911", id: sent[0]!.id } });
const saved = (side: Workspace) => on(side, async () => (await prisma.whatsAppMessage.findMany({ orderBy: { createdAt: "asc" } })).map((m) => (m.direction === "INBOUND" ? `tap: ${m.body}` : m.templateName)));

for (const side of SIDES) {
  const other = side === "main" ? "ai_adoption" : "main";
  describe(`the offer sent from ${side}`, () => {
    for (const [button, answer] of [["register", "registration_confirmation"], ["demo", "free_demo_confirmation"]] as const) {
      it(`answers "${BUTTONS[button].text}" with ${answer}, once, in the same chat`, async () => {
        await sendOffer(side);
        assert.deepEqual(sent.map((m) => [m.template, m.payloads]), [[OFFER, ["REGISTER_TO_CONFIRM", "BOOK_FREE_DEMO"]]]);
        await tap(BUTTONS[button]);
        assert.deepEqual(sent.map((m) => m.template), [OFFER, answer]);
        assert.deepEqual(await saved(side), [OFFER, `tap: ${BUTTONS[button].text}`, answer]);
        assert.deepEqual(await saved(other), []);
        await tap(BUTTONS[button]); // again
        assert.equal(sent.length, 2);
      });
    }

    it("gives the lead's owner a task for a demo, and saves the name and number the customer sends", async () => {
      const lead = await sendOffer(side);
      await tap(BUTTONS.demo);
      await customerSends({ type: "text", text: { body: "Ravi Kumar 9811111111" } });
      const [task] = await on(side, () => prisma.task.findMany({ where: { leadId: lead.id } }));
      assert.equal(task?.assignedToId, users[side]);
      assert.match(task!.description!, /Name: Ravi Kumar \| Contact: 9811111111/);
    });

    it("sends an answer that a restart interrupted", async () => {
      const lead = await sendOffer(side);
      await on(side, () => prisma.whatsAppFollowupRun.create({ data: { flow: "QR_REGISTRATION", leadId: lead.id, triggerMessageId: randomUUID(), templateName: "registration_confirmation" } }));
      await sweepFollowups();
      assert.deepEqual(sent.map((m) => m.template), [OFFER, "registration_confirmation"]);
    });
  });
}
