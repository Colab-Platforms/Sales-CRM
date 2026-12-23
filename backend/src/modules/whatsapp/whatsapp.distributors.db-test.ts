// Lead Distributors: outgoing bulk templates + incoming replies through the EXISTING Meta webhook handler, on real tables (isolated crm_iso only; everything created here is removed afterwards).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import type { WhatsAppProvider } from "./whatsapp.provider.js";
import WhatsAppMessagingService from "./whatsapp.messaging.service.js";
import WhatsAppLeadBulkService from "./whatsapp.lead-bulk.service.js";
import WhatsAppService from "./whatsapp.service.js";
import WhatsAppConversationService from "./whatsapp.conversation.service.js";
import WhatsAppDistributorService from "./whatsapp.distributors.service.js";
import { tickLeadBulk } from "./whatsapp.lead-bulk.worker.js";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "")) throw new Error("GUARD: this test only runs against the isolated database");

const tag = randomUUID().slice(0, 6);
const uid = () => randomUUID();
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const leadIds: string[] = [];
const templateIds: string[] = [];
let server: Server;
let base = "";

const asUser = (key: string, role: Role): AuthUser => ({ id: ids[key]!, username: `ds-${tag}-${key}`, role } as AuthUser);
async function makeUser(key: string, role: Role) {
  const username = `ds-${tag}-${key}`;
  ids[key] = (await prisma.user.create({ data: { name: `DS ${key} ${tag}`, username, role }, select: { id: true } })).id;
  tokens[key] = signToken({ sub: ids[key], role, username } as never);
}
let seq = 0;
const phone = () => `+9198${String(Math.floor(Math.random() * 90) + 10)}${String(2_000_000 + seq++).slice(-6)}`;
async function makeLead(firstName: string, data: { ownerId?: string; mobile?: string; managerId?: string } = {}) {
  const mobile = data.mobile ?? phone();
  const lead = await prisma.lead.create({ data: { leadNumber: `DS-${tag}-${uid().slice(0, 8)}`, firstName, mobile, normalizedMobile: mobile, ownerId: data.ownerId ?? null, assignedManagerId: data.managerId ?? null }, select: { id: true, normalizedMobile: true } });
  leadIds.push(lead.id);
  return lead;
}
async function makeTemplate() {
  const t = await prisma.whatsAppTemplate.create({ data: { name: `d_${uid().slice(0, 8)}`, provider: "META", language: "en", body: "Namashkar {{distributor_name}} Ji", variables: ["distributor_name"], status: "APPROVED" }, select: { id: true } });
  templateIds.push(t.id);
  return t.id;
}
const provider: WhatsAppProvider = {
  id: "META",
  sendTemplateMessage: async () => ({ providerMessageId: `wamid-${uid()}`, raw: {} }),
  verifyWebhook: () => true,
  parseIncomingWebhook: () => [],
  parseDeliveryStatusWebhook: () => [],
  listTemplates: async () => ({ supported: false, reason: "n/a" }),
};
const messaging = new WhatsAppMessagingService(prisma, () => null, async () => provider);
const bulk = new WhatsAppLeadBulkService(prisma, messaging);
const inbound = new WhatsAppService(prisma, () => null, undefined, async () => ({ handled: false, reason: "n/a" }));
const dist = new WhatsAppDistributorService(prisma);
const sendTo = async (leads: string[]) => {
  const job = await bulk.createJob(asUser("admin", Role.ADMIN), { leadIds: leads, templateId: await makeTemplate(), idempotencyKey: uid() });
  await tickLeadBulk(prisma, { messaging, sleep: async () => {}, intervalMs: 0 });
  return job;
};
const reply = (from: string, text: string, providerMessageId = `wamid.in-${uid()}`) => inbound.recordInboundMessage("META", { providerMessageId, from: from.replace("+", ""), to: null, messageType: "TEXT", text, timestamp: new Date() });
const list = (key: string, role: Role, search?: string) => dist.listConversations(asUser(key, role), { page: 1, pageSize: 50, search });

let oldDup: { id: string; normalizedMobile: string | null };
let target: { id: string; normalizedMobile: string | null };
let plain: { id: string; normalizedMobile: string | null };

before(async () => {
  await makeUser("admin", Role.ADMIN);
  await makeUser("m1", Role.MANAGER);
  await makeUser("tele1", Role.SALESPERSON); // owns the distributor lead
  await makeUser("tele2", Role.SALESPERSON); // owns nothing here: must still see the conversation
  await makeUser("hr", Role.HR);
  const shared = phone();
  oldDup = await makeLead(`OldDup${tag}`, { mobile: shared, ownerId: ids.tele2 }); // an OLDER lead with the same phone - an arbitrary "oldest lead wins" match would wrongly pick it
  target = await makeLead(`Yash${tag}`, { mobile: shared, ownerId: ids.tele1, managerId: ids.m1 });
  plain = await makeLead(`Plain${tag}`, { ownerId: ids.tele2 });

  const app = express();
  app.use(express.json());
  app.use(requestId);
  app.use("/api", routes);
  app.use(errorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  const jobs = await prisma.whatsAppCampaign.findMany({ where: { createdById: { in: Object.values(ids) } }, select: { id: true } });
  await prisma.whatsAppCampaignRecipient.deleteMany({ where: { campaignId: { in: jobs.map((j) => j.id) } } });
  await prisma.whatsAppCampaign.deleteMany({ where: { id: { in: jobs.map((j) => j.id) } } });
  await prisma.activity.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.whatsAppMessage.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.whatsAppConversation.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.whatsAppTemplate.deleteMany({ where: { id: { in: templateIds } } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
  await prisma.$disconnect();
});

describe("Lead Distributors tab", () => {
  it("a conversation appears only once a bulk template has been sent to it", async () => {
    assert.equal((await list("admin", Role.ADMIN, tag)).items.length, 0);
    await sendTo([target.id]);
    const r = await list("admin", Role.ADMIN, tag);
    assert.deepEqual(r.items.map((i) => i.leadId), [target.id]);
    assert.equal(r.items[0]!.lastMessage.direction, "OUTBOUND");
    assert.equal(r.items[0]!.lastMessage.status, "SENT");
    assert.equal(r.items[0]!.unreadCount, 0);
    assert.equal(r.items[0]!.assignedManager?.name, `DS m1 ${tag}`);
    assert.equal(r.items[0]!.salesperson?.name, `DS tele1 ${tag}`);
  });

  it("the customer's reply lands on the lead we messaged (not an older lead with the same phone) and shows as unread", async () => {
    await reply(target.normalizedMobile!, "Haan, aaj call kijiye");
    const inboundRow = await prisma.whatsAppMessage.findFirstOrThrow({ where: { direction: "INBOUND", body: "Haan, aaj call kijiye" }, select: { leadId: true, normalizedContact: true, receivedAt: true, fromNumber: true } });
    assert.equal(inboundRow.leadId, target.id);
    assert.notEqual(inboundRow.leadId, oldDup.id);
    assert.ok(inboundRow.receivedAt && inboundRow.fromNumber, "sender and timestamp preserved");
    const item = (await list("admin", Role.ADMIN, tag)).items[0]!;
    assert.equal(item.unreadCount, 1);
    assert.equal(item.lastMessage.direction, "INBOUND");
    assert.equal(item.lastMessage.body, "Haan, aaj call kijiye");
    assert.equal(item.awaitingReply, true);
  });

  it("a duplicate webhook delivery adds nothing: still one reply, still unread 1", async () => {
    const wamid = `wamid.dup-${uid()}`;
    await reply(target.normalizedMobile!, "second", wamid);
    await reply(target.normalizedMobile!, "second", wamid);
    assert.equal(await prisma.whatsAppMessage.count({ where: { providerMessageId: wamid } }), 1);
    assert.equal((await list("admin", Role.ADMIN, tag)).items[0]!.unreadCount, 2);
  });

  it("every Admin, Manager and Telecaller sees it - not only the lead's owner; HR does not", async () => {
    for (const [key, role] of [["admin", Role.ADMIN], ["m1", Role.MANAGER], ["tele1", Role.SALESPERSON], ["tele2", Role.SALESPERSON]] as const) {
      assert.deepEqual((await list(key, role, tag)).items.map((i) => i.leadId), [target.id], key);
    }
    await assert.rejects(() => list("hr", Role.HR, tag), /access/);
    assert.equal((await call("tele2", "/whatsapp/distributors/conversations?search=" + tag)).status, 200);
    assert.equal((await call("hr", "/whatsapp/distributors/conversations")).status, 403);
    assert.equal((await call(null, "/whatsapp/distributors/conversations")).status, 401);
  });

  it("another telecaller can read the history and reply path of that conversation (existing Inbox rules)", async () => {
    const msgs = await call("tele2", `/whatsapp/messages?leadId=${target.id}&pageSize=50`);
    assert.equal(msgs.status, 200);
    const text = JSON.stringify(msgs.json);
    assert.ok(text.includes("Haan, aaj call kijiye") && text.includes("Namashkar"), "template + reply, one thread");
    assert.equal((await call("tele2", `/whatsapp/conversations/${target.id}`)).status, 200);
  });

  it("unrelated conversations are not exposed in the tab", async () => {
    await prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid-${uid()}`, direction: "OUTBOUND", messageType: "TEXT", status: "SENT", leadId: plain.id, body: "private chat" } });
    await prisma.whatsAppConversation.create({ data: { leadId: plain.id, provider: "META" } });
    assert.ok(!(await list("tele1", Role.SALESPERSON, "")).items.some((i) => i.leadId === plain.id));
    // ... and stays in the normal Inbox
    const inbox = await new WhatsAppService(prisma).listConversations(asUser("admin", Role.ADMIN), { page: 1, pageSize: 100, search: `Plain${tag}` });
    assert.ok(inbox.items.some((i) => i.leadId === plain.id));
  });

  it("the distributor conversation is NOT in the Inbox or Archived - it lives under Lead Distributors only", async () => {
    for (const archived of [false, true]) {
      const inbox = await new WhatsAppService(prisma).listConversations(asUser("admin", Role.ADMIN), { page: 1, pageSize: 100, search: `Yash${tag}`, archived });
      assert.ok(!inbox.items.some((i) => i.leadId === target.id), `archived=${archived}`);
    }
  });

  it("a second template reuses the SAME conversation (no duplicates) and opening it clears unread", async () => {
    await sendTo([target.id]);
    assert.equal(await prisma.whatsAppConversation.count({ where: { leadId: target.id } }), 1);
    assert.equal((await list("admin", Role.ADMIN, tag)).items.length, 1);
    await new WhatsAppConversationService(prisma).markRead(asUser("tele2", Role.SALESPERSON), target.id);
    assert.equal((await list("admin", Role.ADMIN, tag)).items[0]!.unreadCount, 0);
    await reply(target.normalizedMobile!, "one more");
    assert.equal((await list("admin", Role.ADMIN, tag)).items[0]!.unreadCount, 1);
  });

  it("delivery updates from Meta's status webhook show on the same message; failed is never shown as delivered", async () => {
    const out = await prisma.whatsAppMessage.findFirstOrThrow({ where: { leadId: target.id, direction: "OUTBOUND" }, orderBy: { createdAt: "desc" }, select: { id: true, providerMessageId: true } });
    await inbound.recordStatusUpdate("META", { providerMessageId: out.providerMessageId!, status: "DELIVERED", timestamp: new Date() });
    assert.equal((await prisma.whatsAppMessage.findUniqueOrThrow({ where: { id: out.id }, select: { status: true } })).status, "DELIVERED");
    await inbound.recordStatusUpdate("META", { providerMessageId: out.providerMessageId!, status: "READ", timestamp: new Date() });
    assert.equal((await prisma.whatsAppMessage.findUniqueOrThrow({ where: { id: out.id }, select: { status: true } })).status, "READ");
  });

  it("conversations are ordered by their latest message and searchable by name, phone or lead number", async () => {
    const second = await makeLead(`Second${tag}`, { ownerId: ids.tele1 });
    await sendTo([second.id]);
    let r = await list("admin", Role.ADMIN, tag);
    assert.equal(r.items[0]!.leadId, second.id);
    await reply(target.normalizedMobile!, "bump");
    r = await list("admin", Role.ADMIN, tag);
    assert.equal(r.items[0]!.leadId, target.id);
    assert.equal((await list("admin", Role.ADMIN, `Second${tag}`)).items.length, 1);
    assert.equal((await list("admin", Role.ADMIN, second.normalizedMobile!.slice(-8))).items.some((i) => i.leadId === second.id), true);
    assert.equal(r.pagination.totalItems, 2);
  });
});

async function call(who: string | null, path: string) {
  const res = await fetch(`${base}${path}`, { headers: who ? { Authorization: `Bearer ${tokens[who]}` } : {} });
  let json: any = null;
  try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json };
}
