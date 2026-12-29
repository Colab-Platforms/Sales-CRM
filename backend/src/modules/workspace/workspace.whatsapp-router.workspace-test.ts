// One WhatsApp number, two sides: every incoming message and receipt must be saved on the side it belongs to, once.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import type { PrismaClient } from "../../../generated/prisma/client.js";
import type { NormalizedIncomingMessage } from "../whatsapp/whatsapp.provider.js";
import type { Workspace } from "./workspace.context.js";
import { query, startWorkspaceDatabase } from "./workspace.testkit.js";

const database = await startWorkspaceDatabase();
Object.assign(process.env, { WHATSAPP_PROVIDER: "AISENSY", AISENSY_API_KEY: "k", AISENSY_SOURCE_NUMBER: "911", AISENSY_WEBHOOK_SECRET: "s", AI_PROVIDER: "none" });
const { currentWorkspace, runInWorkspace } = await import("./workspace.context.js");
const { createDatabaseClient, mainClient, setAiAdoptionClient } = await import("./workspace.clients.js");
const { workspaceForInbound, workspaceForStatus } = await import("./workspace.whatsapp-router.js");
const { prisma } = await import("../../lib/prisma.js");
const { encryptJson } = await import("../../utils/crypto.js");
const { getActiveVerifyToken, getMetaWhatsAppProvider } = await import("../whatsapp/whatsapp.meta.factory.js");
const { getWhatsAppProvider } = await import("../whatsapp/whatsapp.factory.js");
const { resolveAIProvider } = await import("../whatsapp/whatsapp.ai.factory.js");
const { markDistributorConversation } = await import("../whatsapp/whatsapp.lead-bulk.worker.js");
const { DISTRIBUTOR_INTERESTED_PAYLOAD } = await import("../whatsapp/whatsapp.distributor-constants.js");
const { default: WhatsAppService, drainWhatsAppBackgroundWork } = await import("../whatsapp/whatsapp.service.js");
const { default: metaWebhookRoutes } = await import("../whatsapp/whatsapp.meta.webhook.routes.js");

const FROM = "919876543210"; // as Meta sends it
const APP_SECRET = "app-secret";
let ai: PrismaClient;
before(async () => {
  ai = createDatabaseClient(database.aiUrl, { schema: "ai_adoption" });
  await prisma.whatsAppConfig.create({
    data: {
      phoneNumberId: "MAIN-PHONE-ID",
      businessAccountId: "WABA",
      isActive: true,
      credentials: encryptJson({ accessToken: "t", appSecret: APP_SECRET, verifyToken: "verify-me", ai: { enabled: true, geminiApiKey: "key", model: "gemini-test" } }),
    },
  });
});
beforeEach(async () => {
  setAiAdoptionClient(ai);
  await query(database.adminUrl, ["public", "ai_adoption"].map((s) => `TRUNCATE ${s}.leads, ${s}.sources, ${s}.whatsapp_messages, ${s}.webhook_events CASCADE`).join(";"));
});
after(async () => {
  await drainWhatsAppBackgroundWork();
  await mainClient.$disconnect();
  await ai.$disconnect();
  await database.stop();
});

const on = <T>(side: Workspace, work: () => PromiseLike<T>) => runInWorkspace(side, async () => work());
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
const addLead = (side: Workspace, normalizedMobile = `+${FROM}`) =>
  on(side, async () => {
    const source = (await prisma.source.findFirst()) ?? (await prisma.source.create({ data: { name: "S", type: "CSV", status: "ACTIVE" } }));
    return prisma.lead.create({ data: { leadNumber: randomUUID().slice(0, 12), firstName: side, mobile: normalizedMobile, normalizedMobile, sourceId: source.id } });
  });
const sent = (side: Workspace, providerMessageId: string, minutes: number, more: { status?: "SENT" | "FAILED" | "DELIVERED"; contact?: string; direction?: "INBOUND" | "OUTBOUND"; leadId?: string } = {}) =>
  on(side, () => prisma.whatsAppMessage.create({
    data: { provider: "META", providerMessageId, direction: more.direction ?? "OUTBOUND", messageType: "TEXT", status: more.status ?? "SENT", normalizedContact: more.contact ?? `+${FROM}`, createdAt: minutesAgo(minutes), leadId: more.leadId },
  }));
const inbound = (more: Partial<NormalizedIncomingMessage> = {}): NormalizedIncomingMessage => ({ providerMessageId: `wamid.${randomUUID()}`, from: FROM, to: "911", messageType: "TEXT", text: "hello", timestamp: new Date(), ...more });
const count = (side: Workspace) => on(side, () => prisma.whatsAppMessage.count({ where: { direction: "INBOUND" } }));

describe("which side an incoming message belongs to", () => {
  it("the side that already saved it, even if main has messaged the phone since", async () => {
    await sent("ai_adoption", "IN-1", 10, { direction: "INBOUND" });
    await sent("main", "OUT-1", 1);
    assert.equal(await workspaceForInbound(inbound({ providerMessageId: "IN-1" })), "ai_adoption");
  });
  it("main, when main already saved it and AI has messaged the phone since", async () => {
    await sent("main", "IN-1", 10, { direction: "INBOUND" });
    await sent("ai_adoption", "OUT-1", 1);
    assert.equal(await workspaceForInbound(inbound({ providerMessageId: "IN-1" })), "main");
  });
  it("the side that sent the message it replies to, even if the other wrote later", async () => {
    await sent("ai_adoption", "AI-1", 10);
    await sent("main", "MAIN-1", 1);
    assert.equal(await workspaceForInbound(inbound({ replyToProviderMessageId: "AI-1" })), "ai_adoption");
    await sent("ai_adoption", "AI-2", 0);
    assert.equal(await workspaceForInbound(inbound({ replyToProviderMessageId: "MAIN-1" })), "main");
  });
  it("otherwise the side that messaged the phone last", async () => {
    await sent("main", "MAIN-1", 10);
    await sent("ai_adoption", "AI-1", 5);
    assert.equal(await workspaceForInbound(inbound()), "ai_adoption");
    await sent("main", "MAIN-2", 1);
    assert.equal(await workspaceForInbound(inbound()), "main");
  });
  it("not counting a message that failed to send", async () => {
    await sent("main", "MAIN-1", 10, { status: "DELIVERED" });
    await sent("ai_adoption", "AI-1", 1, { status: "FAILED" });
    assert.equal(await workspaceForInbound(inbound()), "main");
  });
  it("otherwise the only side that has the number as a lead", async () => {
    await addLead("ai_adoption");
    assert.equal(await workspaceForInbound(inbound()), "ai_adoption");
    await addLead("main");
    assert.equal(await workspaceForInbound(inbound()), "main");
  });
  it("otherwise main", async () => {
    assert.equal(await workspaceForInbound(inbound()), "main");
    assert.equal(await workspaceForInbound(inbound({ from: "not a phone" })), "main");
  });
  for (const contact of ["919876543210", "+919876543210", "9876543210"]) {
    it(`whichever way AI Adoption stored the number (${contact})`, async () => {
      await sent("ai_adoption", "AI-1", 1, { contact });
      assert.equal(await workspaceForInbound(inbound()), "ai_adoption");
    });
  }
  it("always main while AI Adoption is off", async () => {
    await sent("ai_adoption", "AI-1", 1);
    setAiAdoptionClient(null);
    assert.equal(await workspaceForInbound(inbound({ replyToProviderMessageId: "AI-1" })), "main");
    assert.equal(await workspaceForStatus({ providerMessageId: "AI-1" }), "main");
  });
  it("for a receipt, the side that sent the message; main when nobody did (daily reports)", async () => {
    await sent("ai_adoption", "AI-1", 1);
    assert.equal(await workspaceForStatus({ providerMessageId: "AI-1" }), "ai_adoption");
    assert.equal(await workspaceForStatus({ providerMessageId: "REPORT-1" }), "main");
  });
  it("while the AI Adoption database cannot answer: main's own at once; anything else is retried twice, then goes to main", async () => {
    await sent("main", "MAIN-1", 5);
    await sent("main", "IN-1", 5, { direction: "INBOUND" });
    const unreachable = createDatabaseClient("postgresql://x:y@127.0.0.1:1/none", { schema: "ai_adoption" });
    setAiAdoptionClient(unreachable);
    assert.equal(await workspaceForInbound(inbound({ replyToProviderMessageId: "MAIN-1" })), "main");
    assert.equal(await workspaceForInbound(inbound({ providerMessageId: "IN-1" })), "main");
    assert.equal(await workspaceForStatus({ providerMessageId: "MAIN-1" }), "main");
    for (const attempt of [1, 2]) {
      await assert.rejects(workspaceForInbound(inbound(), attempt));
      await assert.rejects(workspaceForStatus({ providerMessageId: "X" }, attempt));
    }
    assert.equal(await workspaceForInbound(inbound(), 3), "main");
    assert.equal(await workspaceForStatus({ providerMessageId: "X" }, 3), "main");
    await unreachable.$disconnect();
  });
});

describe("Meta's webhook with both sides on", () => {
  let server: Server;
  before(async () => {
    server = express().use("/hook", express.raw({ type: "*/*" }), metaWebhookRoutes).listen(0, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
  });
  after(() => void server.close());

  const deliver = async (value: object, marker: number) => {
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "WABA", time: marker, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "911", phone_number_id: "MAIN-PHONE-ID" }, ...value } }] }] });
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(body).digest("hex")}` } });
    assert.equal(response.status, 200);
    for (let i = 0; i < 100; i++) {
      const open = await mainClient.webhookEvent.count({ where: { status: { not: "PROCESSED" } } });
      if (open === 0) return;
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.fail(`not processed: ${JSON.stringify(await mainClient.webhookEvent.findMany({ select: { status: true, error: true } }))}`);
  };
  const text = (id: string, from: string, replyTo: string) => ({ id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: id }, context: { from: "911", id: replyTo } });

  it("saves each message of one delivery once, on its own side, and each receipt too", async () => {
    await sent("main", "MAIN-1", 5, { leadId: (await addLead("main")).id });
    await sent("ai_adoption", "AI-1", 5, { contact: "+919811111111", leadId: (await addLead("ai_adoption", "+919811111111")).id });
    const messages = [text("reply-to-main", FROM, "MAIN-1"), text("reply-to-ai", "919811111111", "AI-1")];
    await deliver({ messages }, 1);
    await deliver({ messages }, 2); // the same messages again in another envelope
    for (const [side, id] of [["main", "reply-to-main"], ["ai_adoption", "reply-to-ai"]] as const) {
      const rows = await on(side, () => prisma.whatsAppMessage.findMany({ where: { direction: "INBOUND" }, include: { lead: true } }));
      assert.deepEqual(rows.map((r) => [r.providerMessageId, r.lead?.firstName]), [[id, side]]);
    }
    await deliver({ statuses: ["AI-1", "MAIN-1"].map((id) => ({ id, status: "read", timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: FROM })) }, 3);
    for (const [side, id] of [["main", "MAIN-1"], ["ai_adoption", "AI-1"]] as const) assert.equal((await on(side, () => prisma.whatsAppMessage.findFirstOrThrow({ where: { providerMessageId: id } }))).status, "READ");
    assert.equal(await on("ai_adoption", () => prisma.webhookEvent.count()), 0); // raw deliveries stay in main, once
  });
});

describe("sending and replies on the AI Adoption side", () => {
  it("uses the connection and AI settings saved in main, and its own copy never matters", async () => {
    const phoneIdOf = (provider: unknown) => (provider as { config: { phoneNumberId: string } } | null)?.config.phoneNumberId;
    assert.equal(phoneIdOf(await on("ai_adoption", () => getMetaWhatsAppProvider())), "MAIN-PHONE-ID");
    assert.equal(await on("ai_adoption", () => getActiveVerifyToken()), "verify-me");
    assert.notEqual(await on("ai_adoption", () => resolveAIProvider()), null);
    await on("ai_adoption", () => prisma.$transaction(async (tx) => assert.equal(phoneIdOf(await getMetaWhatsAppProvider(tx)), "MAIN-PHONE-ID")));
  });

  it("never uses the other WhatsApp providers", async () => {
    assert.equal(getWhatsAppProvider()?.id, "AISENSY");
    assert.equal(await on("ai_adoption", async () => getWhatsAppProvider()), null);
    assert.equal((await on("ai_adoption", async () => new WhatsAppService().getStatus())).configured, false);
  });

  it("keeps bulk-sent chats in the Inbox; main moves them to Lead Distributors as before", async () => {
    const admin = { id: randomUUID(), role: "ADMIN" as const, username: "a" };
    for (const [side, listed] of [["main", 0], ["ai_adoption", 1]] as const) {
      const lead = await addLead(side);
      await sent(side, `${side}-bulk`, 1, { leadId: lead.id });
      await on(side, () => markDistributorConversation(prisma, lead.id, new Date()));
      const conversation = await on(side, () => prisma.whatsAppConversation.findUniqueOrThrow({ where: { leadId: lead.id } }));
      assert.equal(conversation.distributorSince === null, side === "ai_adoption");
      const list = await on(side, () => new WhatsAppService().listConversations(admin, { page: 1, pageSize: 20 }));
      assert.equal(list.items.length, listed);
    }
  });

  it("still lists a customer who replied before a big bulk send", async () => {
    const admin = { id: randomUUID(), role: "ADMIN" as const, username: "a" };
    const replied = await addLead("ai_adoption");
    await sent("ai_adoption", "early-reply", 60, { direction: "INBOUND", leadId: replied.id });
    await sent("ai_adoption", "our-answer", 50, { leadId: replied.id });
    await query(database.adminUrl, `
      SET search_path TO ai_adoption;
      INSERT INTO leads (id, lead_number, first_name, source_id, normalized_mobile, updated_at) SELECT gen_random_uuid(), 'B-' || n, 'Bulk', (SELECT id FROM sources LIMIT 1), '+9170000' || lpad(n::text, 5, '0'), now() FROM generate_series(1, 600) n;
      INSERT INTO whatsapp_messages (id, provider, direction, message_type, status, lead_id, created_at, updated_at) SELECT gen_random_uuid(), 'META', 'OUTBOUND', 'TEXT', 'SENT', id, now(), now() FROM leads WHERE first_name = 'Bulk'`);
    const all = await on("ai_adoption", () => new WhatsAppService().listConversations(admin, { page: 1, pageSize: 1000 }));
    const row = all.items.find((item) => item.leadId === replied.id);
    assert.ok(row, "the chat with the reply is missing from the Inbox");
    assert.equal(row.lastMessage.direction, "OUTBOUND"); // its real newest message
    assert.equal(all.items[0]!.leadId, replied.id); // replies first
    assert.equal(new Set(all.items.map((item) => item.leadId)).size, all.items.length);
  });

  it("lists customers who replied first, the newest reply on top; main stays newest message first", async () => {
    const admin = { id: randomUUID(), role: "ADMIN" as const, username: "a" };
    for (const [side, expected] of [["main", ["quiet", "early", "late"]], ["ai_adoption", ["late", "early", "quiet"]]] as const) {
      const ids: Record<string, string> = {};
      for (const [i, name] of ["early", "late", "quiet"].entries()) ids[(await addLead(side, `+91981111111${i}`)).id] = name;
      const idOf = (name: string) => Object.keys(ids).find((id) => ids[id] === name)!;
      await sent(side, `${side}-1`, 60, { direction: "INBOUND", leadId: idOf("early") });
      await sent(side, `${side}-2`, 30, { direction: "INBOUND", leadId: idOf("late") });
      await sent(side, `${side}-3`, 5, { leadId: idOf("early") }); // our answer does not move a chat
      await sent(side, `${side}-4`, 1, { leadId: idOf("quiet") });
      const list = await on(side, () => new WhatsAppService().listConversations(admin, { page: 1, pageSize: 20 }));
      assert.deepEqual(list.items.map((item) => ids[item.leadId]), expected, side);
    }
  });

  it("does not start the distributor follow-up", async () => {
    const tap = (id: string) => inbound({ providerMessageId: id, messageType: "INTERACTIVE", text: null, interactive: { kind: "BUTTON_REPLY", text: "Yes, I'm Interested", payload: DISTRIBUTOR_INTERESTED_PAYLOAD } as NormalizedIncomingMessage["interactive"] });
    for (const [side, runs] of [["main", 1], ["ai_adoption", 0]] as const) {
      await addLead(side);
      await on(side, () => new WhatsAppService().recordInboundMessage("META", tap(`${side}-tap`)));
      await drainWhatsAppBackgroundWork();
      assert.equal(await on(side, () => prisma.whatsAppFollowupRun.count()), runs, side);
      assert.equal(await on(side, () => prisma.whatsAppConversation.count({ where: { distributorSince: { not: null } } })), runs, side);
      assert.equal(await count(side), 1);
    }
  });

  it("does not answer the buttons of the digital growth offer; main does as before", async () => {
    for (const [side, runs] of [["main", 1], ["ai_adoption", 0]] as const) {
      await addLead(side);
      await on(side, () => new WhatsAppService().recordInboundMessage("META", inbound({ providerMessageId: `${side}-offer`, messageType: "INTERACTIVE", text: null, interactive: { kind: "BUTTON_REPLY", text: "Book a Free Demo", payload: "BOOK_FREE_DEMO" } as NormalizedIncomingMessage["interactive"] })));
      await drainWhatsAppBackgroundWork();
      assert.equal(await on(side, () => prisma.whatsAppFollowupRun.count({ where: { flow: "QR_DEMO" } })), runs, side);
      assert.equal(await count(side), 1); // the tap itself is in the Inbox on both sides
    }
  });

  it("still releases a held daily report, which lives in main", async () => {
    const asked: [string, Workspace][] = [];
    const service = new WhatsAppService(undefined, undefined, undefined, async (phone) => {
      asked.push([phone, currentWorkspace()]);
      return { handled: false, reason: "test" };
    });
    await on("ai_adoption", () => service.recordInboundMessage("META", inbound()));
    await drainWhatsAppBackgroundWork();
    assert.deepEqual(asked, [[FROM, "main"]]);
    assert.equal(await count("ai_adoption"), 1);
    assert.equal(await count("main"), 0);
  });
});
