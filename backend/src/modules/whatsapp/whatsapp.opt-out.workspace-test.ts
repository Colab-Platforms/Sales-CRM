// A customer who replies STOP gets no more bulk messages from either side of the CRM (both send from one number); START undoes it.
// Meta is replaced at the network edge only, so the real webhook and sending code runs.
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
const FROM = PHONE.slice(1); // as Meta sends it
const APP_SECRET = "app-secret";

const sentTo: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
  assert.match(url, /^https:\/\/graph\.facebook\.com\//, `unexpected request to ${url}`);
  sentTo.push(JSON.parse(String(init?.body)).to);
  return Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
};

const { runInWorkspace } = await import("../workspace/workspace.context.js");
const { createDatabaseClient, mainClient, setAiAdoptionClient } = await import("../workspace/workspace.clients.js");
const { prisma } = await import("../../lib/prisma.js");
const { encryptJson } = await import("../../utils/crypto.js");
const { applyConsentKeyword, optedOutLeadIds } = await import("./whatsapp.opt-out.js");
const { default: LeadService } = await import("../lead/lead.service.js");
const { default: WhatsAppLeadBulkService } = await import("./whatsapp.lead-bulk.service.js");
const { default: WhatsAppBulkSendService } = await import("./whatsapp.bulk-send.service.js");
const { default: WhatsAppCampaignService } = await import("./whatsapp.campaign.service.js");
const { tickLeadBulk } = await import("./whatsapp.lead-bulk.worker.js");
const { tickCampaigns } = await import("./whatsapp.campaign.scheduler.js");
const { drainWhatsAppBackgroundWork } = await import("./whatsapp.service.js");
const { default: metaWebhookRoutes } = await import("./whatsapp.meta.webhook.routes.js");

let ai: PrismaClient;
let server: Server;
const admins = {} as Record<Workspace, { id: string; role: "ADMIN"; username: string }>;
const on = <T>(side: Workspace, work: () => PromiseLike<T>) => runInWorkspace(side, async () => work());
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 29, 10, minutes));

before(async () => {
  ai = createDatabaseClient(database.aiUrl, { schema: "ai_adoption" });
  setAiAdoptionClient(ai);
  for (const side of SIDES) {
    const user = await on(side, () => prisma.user.create({ data: { name: side, username: `${side}_admin`, role: "ADMIN" } }));
    admins[side] = { id: user.id, role: "ADMIN", username: user.username };
  }
  await mainClient.whatsAppConfig.create({ data: { phoneNumberId: "MAIN-PHONE-ID", businessAccountId: "WABA", isActive: true, credentials: encryptJson({ accessToken: "t", appSecret: APP_SECRET, verifyToken: "v" }) } });
  server = express().use("/hook", express.raw({ type: "*/*" }), metaWebhookRoutes).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
});
beforeEach(async () => {
  setAiAdoptionClient(ai);
  sentTo.length = 0;
  await query(database.adminUrl, ["public", "ai_adoption"].map((s) => `TRUNCATE ${s}.leads, ${s}.sources, ${s}.whatsapp_messages, ${s}.whatsapp_campaigns, ${s}.whatsapp_templates, ${s}.webhook_events, ${s}.whatsapp_opt_outs CASCADE`).join(";"));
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

const addLead = (side: Workspace, normalizedMobile = PHONE) =>
  on(side, async () => {
    const source = (await prisma.source.findFirst()) ?? (await prisma.source.create({ data: { name: "S", type: "CSV", status: "ACTIVE" } }));
    return prisma.lead.create({ data: { leadNumber: randomUUID().slice(0, 12), firstName: side, mobile: normalizedMobile, normalizedMobile, sourceId: source.id, ...(side === "main" ? { lifecycleStage: "CUSTOMER" } : {}) } }); // main campaigns go to customers only
  });
const addTemplate = (side: Workspace) =>
  on(side, () => prisma.whatsAppTemplate.create({ data: { name: `hello_${randomUUID().slice(0, 8)}`, provider: "META", language: "en", category: "UTILITY", body: "Hello", variables: [], status: "APPROVED" } }));
const preferences = (side: Workspace) => on(side, () => prisma.communicationPreference.findMany({ orderBy: { leadId: "asc" }, select: { leadId: true, channel: true, status: true, source: true, optedOutAt: true, consentAt: true } }));
const statuses = async () => Object.fromEntries(await Promise.all(SIDES.map(async (side) => [side, (await preferences(side)).map((p) => p.status)])));

/** One message from the customer, delivered the way Meta delivers it, and processed. */
async function reply(message: object, id = `wamid.${randomUUID()}`, marker: number = Math.random()) {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "WABA", time: marker, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "911", phone_number_id: "MAIN-PHONE-ID" }, messages: [{ id, from: FROM, timestamp: String(at(0).getTime() / 1000), ...message }] } }] }] });
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(body).digest("hex")}` } });
  assert.equal(response.status, 200);
  for (let i = 0; i < 100; i++) {
    if ((await mainClient.webhookEvent.count({ where: { status: { not: "PROCESSED" } } })) === 0) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.fail(`not processed: ${JSON.stringify(await mainClient.webhookEvent.findMany({ select: { status: true, error: true } }))}`);
}
const typed = (body: string) => ({ type: "text", text: { body } });

describe("a STOP reply", () => {
  it("opts out every lead with that phone on both sides, whichever way the number is stored, and stays in the Inbox", async () => {
    const same = { main: [await addLead("main"), await addLead("main", "9876543210")], ai_adoption: [await addLead("ai_adoption")] };
    await addLead("main", "+919811111111"); // someone else
    await reply(typed("Stop."));
    for (const side of SIDES) {
      const expected = same[side as keyof typeof same].map((lead) => ({ leadId: lead.id, channel: "WHATSAPP", status: "OPTED_OUT", source: "WHATSAPP_REPLY", optedOutAt: at(0), consentAt: null }));
      assert.deepEqual(await preferences(side), expected.sort((a, b) => (a.leadId < b.leadId ? -1 : 1)), side);
    }
    assert.deepEqual((await mainClient.whatsAppMessage.findMany()).map((m) => [m.direction, m.body]), [["INBOUND", "Stop."]]);
  });

  it("counts when it is a tap on Meta's button", async () => {
    await addLead("main");
    await reply({ type: "button", button: { text: "Stop promotions", payload: "Stop promotions" } });
    assert.deepEqual(await statuses(), { main: ["OPTED_OUT"], ai_adoption: [] });
  });

  it("changes nothing the second time it is delivered, even after a later START", async () => {
    await addLead("main");
    await reply(typed("STOP"), "wamid.STOP", 1);
    const first = await preferences("main");
    await reply(typed("STOP"), "wamid.STOP", 2);
    assert.deepEqual(await preferences("main"), first);
    await applyConsentKeyword(FROM, "START", at(5));
    assert.deepEqual(await statuses(), { main: ["OPTED_IN"], ai_adoption: [] });
    await reply(typed("STOP"), "wamid.STOP", 3);
    assert.deepEqual(await statuses(), { main: ["OPTED_IN"], ai_adoption: [] });
    await applyConsentKeyword(FROM, "STOP", at(10));
    await applyConsentKeyword(FROM, "START", at(5));
    assert.deepEqual(await statuses(), { main: ["OPTED_OUT"], ai_adoption: [] });
  });

  it("is recorded in the main CRM while AI Adoption is off", async () => {
    await addLead("main");
    setAiAdoptionClient(null);
    await reply(typed("STOP"));
    assert.deepEqual((await mainClient.communicationPreference.findMany()).map((p) => p.status), ["OPTED_OUT"]);
  });
});

describe("a START reply", () => {
  it("undoes a STOP on both sides", async () => {
    for (const side of SIDES) await addLead(side);
    await applyConsentKeyword(FROM, "STOP", at(0));
    await reply({ ...typed("START"), timestamp: String(at(5).getTime() / 1000) });
    assert.deepEqual(await statuses(), { main: ["OPTED_IN"], ai_adoption: ["OPTED_IN"] });
  });
  it("is not taken as consent from someone who never opted out", async () => {
    await addLead("main");
    await reply(typed("START"));
    assert.deepEqual(await statuses(), { main: [], ai_adoption: [] });
  });
});

describe("after a STOP no bulk message goes to that phone", () => {
  const OTHER = "+919811111111";
  for (const side of SIDES) {
    const elsewhere = SIDES.find((s) => s !== side)!;

    it(`${side}: it is left out when a bulk send, an Inbox send or a campaign is prepared - also a lead added after the STOP to the other side`, async () => {
      await addLead(elsewhere);
      await applyConsentKeyword(FROM, "STOP", at(0));
      const stopped = await addLead(side);
      const other = await addLead(side, OTHER);
      const template = await addTemplate(side);
      await on(side, async () => {
        const input = { leadIds: [stopped.id, other.id], templateId: template.id };
        const preview = await new WhatsAppLeadBulkService().preview(admins[side], input);
        assert.deepEqual([preview.summary.OPTED_OUT, preview.summary.READY, preview.affected.map((a) => [a.leadId, a.status])], [1, 1, [[stopped.id, "OPTED_OUT"]]]);
        const inbox = await new WhatsAppBulkSendService().classifyRecipients(admins[side], input);
        assert.equal(inbox.recipients.find((r) => r.leadId === stopped.id)?.status, "OPTED_OUT");
        assert.notEqual(inbox.recipients.find((r) => r.leadId === other.id)?.status, "OPTED_OUT");
        const audience = await new WhatsAppCampaignService().resolveAudience(admins[side], {});
        assert.deepEqual([audience.matched.map((c) => c.leadId), audience.excludedOptedOut], [[other.id], 1]);
      });
    });

    for (const kind of ["LEAD_BULK", "CAMPAIGN"] as const) {
      it(`${side}: it is skipped when the STOP comes after a ${kind} send was created`, async () => {
        const stopped = await addLead(side);
        const other = await addLead(side, OTHER);
        const template = await addTemplate(side);
        const job = await on(side, () => prisma.whatsAppCampaign.create({
          data: { name: "job", kind, status: "RUNNING", templateId: template.id, createdById: admins[side].id, filters: {}, config: { manualValues: {} }, recipientCount: 2, recipients: { create: [{ leadId: stopped.id }, { leadId: other.id }] } },
        }));
        await applyConsentKeyword(FROM, "STOP", at(0));
        await on(side, async () => void (kind === "LEAD_BULK" ? await tickLeadBulk() : await tickCampaigns()));
        const reaches = side === "ai_adoption" || kind === "LEAD_BULK"; // main campaigns use the older provider, which is not set up here
        assert.deepEqual(sentTo.map((to) => to.replace("+", "")), reaches ? [OTHER.slice(1)] : []);
        const rows = await on(side, () => prisma.whatsAppCampaignRecipient.findMany({ where: { campaignId: job.id }, select: { leadId: true, status: true, failureReason: true } }));
        assert.deepEqual(rows.find((r) => r.leadId === stopped.id), { leadId: stopped.id, status: "SKIPPED", failureReason: "Opted out of WhatsApp messages" });
        const { status, failureReason } = rows.find((r) => r.leadId === other.id)!;
        assert.deepEqual([status, failureReason], reaches ? ["SENT", null] : ["SKIPPED", "WhatsApp is not configured"]);
      });
    }
  }

  it("deleting the lead does not forget it: the same number imported again, on either side, is still left out until START", async () => {
    for (const side of SIDES) {
      const lead = await addLead(side);
      await applyConsentKeyword(FROM, "STOP", at(0));
      await on(side, () => new LeadService().deleteLead(admins[side] as never, lead.id));
      assert.equal((await on(side, () => prisma.lead.count())), 0);
      const again = { main: await addLead("main", "9876543210"), ai_adoption: await addLead("ai_adoption") };
      for (const s of SIDES) assert.deepEqual([...(await on(s, () => optedOutLeadIds(prisma, [again[s].id])))], [again[s].id], `deleted on ${side}, seen from ${s}`);
      await applyConsentKeyword(FROM, "START", at(5));
      for (const s of SIDES) assert.equal((await on(s, () => optedOutLeadIds(prisma, [again[s].id]))).size, 0);
      for (const s of SIDES) await on(s, () => prisma.lead.deleteMany());
    }
  });

  it("counts from a number that is on no list: added later, it is left out until START", async () => {
    await applyConsentKeyword(FROM, "STOP", at(0));
    const later = { main: await addLead("main"), ai_adoption: await addLead("ai_adoption") };
    for (const s of SIDES) assert.deepEqual([...(await on(s, () => optedOutLeadIds(prisma, [later[s].id])))], [later[s].id], s);
    await applyConsentKeyword(FROM, "START", at(5));
    for (const s of SIDES) assert.equal((await on(s, () => optedOutLeadIds(prisma, [later[s].id]))).size, 0, s);
  });

  it("main keeps sending while the AI Adoption database cannot answer, and still obeys its own STOPs", async () => {
    const stopped = await addLead("main");
    const other = await addLead("main", OTHER);
    const template = await addTemplate("main");
    const unreachable = createDatabaseClient("postgresql://x:y@127.0.0.1:1/none", { schema: "ai_adoption" });
    setAiAdoptionClient(unreachable);
    await assert.rejects(applyConsentKeyword(FROM, "STOP", at(0), 1)); // tried again later...
    await applyConsentKeyword(FROM, "STOP", at(0), 3); // ...but not for ever
    const job = await mainClient.whatsAppCampaign.create({ data: { name: "job", kind: "LEAD_BULK", status: "RUNNING", templateId: template.id, createdById: admins.main.id, filters: {}, config: { manualValues: {} }, recipientCount: 2, recipients: { create: [{ leadId: stopped.id }, { leadId: other.id }] } } });
    const preview = await new WhatsAppLeadBulkService().preview(admins.main, { leadIds: [stopped.id, other.id], templateId: template.id });
    assert.deepEqual([preview.summary.OPTED_OUT, preview.summary.READY], [1, 1]);
    await tickLeadBulk();
    assert.deepEqual((await mainClient.whatsAppCampaignRecipient.findMany({ where: { campaignId: job.id }, orderBy: { status: "asc" } })).map((r) => r.status).sort(), ["SENT", "SKIPPED"]);
    await unreachable.$disconnect();
  });

  it("a lead without a phone is judged by its own opt-out only", async () => {
    const [a, b] = await on("main", () => Promise.all([1, 2].map((n) => prisma.lead.create({ data: { leadNumber: `N-${n}`, firstName: "No phone" } }))));
    await mainClient.communicationPreference.create({ data: { leadId: a!.id, channel: "WHATSAPP", status: "OPTED_OUT" } });
    assert.deepEqual([...(await optedOutLeadIds(mainClient, [a!.id, b!.id]))], [a!.id]);
  });
});
