// Background work for both sides: imports, bulk sends and campaigns run on the side they were started on, and the two sides take turns on the one WhatsApp number.
// Meta is replaced at the network edge only, so the real sending code runs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import type { PrismaClient } from "../../../generated/prisma/client.js";
import type { Workspace } from "./workspace.context.js";
import { query, startWorkspaceDatabase } from "./workspace.testkit.js";

const database = await startWorkspaceDatabase();
const SIDES: Workspace[] = ["main", "ai_adoption"];

interface Sent { side: Workspace; to: string; url: string; start: number; end: number }
let sends: Sent[] = [];
let duringSend: () => Promise<void> = async () => {};
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
  assert.match(url, /^https:\/\/graph\.facebook\.com\//, `unexpected request to ${url}`);
  const send: Sent = { side: currentWorkspace(), to: JSON.parse(String(init?.body)).to, url, start: performance.now(), end: 0 };
  sends.push(send);
  await duringSend();
  await new Promise((done) => setTimeout(done, 20));
  send.end = performance.now();
  return Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
};

const { currentWorkspace, runInWorkspace } = await import("./workspace.context.js");
const { createDatabaseClient, mainClient, setAiAdoptionClient } = await import("./workspace.clients.js");
const { forEachWorkspace } = await import("./workspace.jobs.js");
const { prisma } = await import("../../lib/prisma.js");
const { signToken } = await import("../../lib/jwt.js");
const { encryptJson } = await import("../../utils/crypto.js");
const { errorHandler } = await import("../../middlewares/errorHandler.js");
const { requestId } = await import("../../middlewares/requestId.js");
const { processChunk, resumeInterruptedImports } = await import("../lead/import/import.runner.js");
const { kickLeadBulk, startLeadBulkScheduler } = await import("../whatsapp/whatsapp.lead-bulk.worker.js");
const { startCampaignScheduler } = await import("../whatsapp/whatsapp.campaign.scheduler.js");
const { default: WhatsAppCampaignService } = await import("../whatsapp/whatsapp.campaign.service.js");
const { default: CustomersService } = await import("../customers/customers.service.js");
const routes = (await import("../../routes.js")).default;

let ai: PrismaClient;
let server: Server;
let base = "";
const users = {} as Record<Workspace, string>;
const on = <T>(side: Workspace, work: () => PromiseLike<T>) => runInWorkspace(side, async () => work());
const until = async (check: () => Promise<boolean>, what: string, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((done) => setTimeout(done, 50))) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};

before(async () => {
  ai = createDatabaseClient(database.aiUrl, { schema: "ai_adoption" });
  setAiAdoptionClient(ai);
  for (const side of SIDES) users[side] = (await on(side, () => prisma.user.create({ data: { name: side, username: side === "main" ? "main_admin" : "ai_adaption", role: "ADMIN" } }))).id;
  await prisma.whatsAppConfig.create({ data: { phoneNumberId: "MAIN-PHONE-ID", businessAccountId: "WABA", isActive: true, credentials: encryptJson({ accessToken: "t", appSecret: "s", verifyToken: "v" }) } });
  server = express().use(requestId).use(express.json()).use("/api", routes).use(errorHandler).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
beforeEach(async () => {
  setAiAdoptionClient(ai);
  sends = [];
  duringSend = async () => {};
  await query(database.adminUrl, SIDES.map((s) => (s === "main" ? "public" : s)).map((s) => `TRUNCATE ${s}.leads, ${s}.lead_import_batches, ${s}.whatsapp_messages, ${s}.whatsapp_campaigns, ${s}.whatsapp_templates CASCADE`).join(";"));
});
after(async () => {
  globalThis.fetch = realFetch;
  server?.closeAllConnections();
  server?.close();
  await mainClient.$disconnect();
  await ai.$disconnect();
  await database.stop();
});

describe("sending a template to every lead, with no filter", () => {
  /** The two requests the Leads page makes: the review, then the send. */
  const requests = async (side: Workspace, templateId: string, expectedTotal: number) => {
    const token = signToken({ sub: users[side], role: "ADMIN", username: side, ...(side === "main" ? {} : { ws: side }) } as never);
    const answers = [];
    for (const [path, more] of [["preview", {}], ["jobs", { idempotencyKey: randomUUID() }]] as const) {
      const response = await fetch(`${base}/whatsapp/lead-bulk/${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ filter: {}, expectedTotal, templateId, ...more }) });
      answers.push({ status: response.status, body: (await response.json()) as { message?: string; data?: any } });
    }
    return answers;
  };
  const prepare = (side: Workspace) =>
    on(side, async () => {
      for (const mobile of ["+919811111111", "+919822222222", "+919833333333"]) await prisma.lead.create({ data: { leadNumber: mobile.slice(-8), firstName: "Lead", mobile, normalizedMobile: mobile } });
      return prisma.whatsAppTemplate.create({ data: { name: `all_${side}`, provider: "META", language: "en", category: "UTILITY", body: "Hello", variables: [], status: "APPROVED" } });
    });

  it("reaches them all on the AI Adoption side", async () => {
    const template = await prepare("ai_adoption");
    const [review, send] = await requests("ai_adoption", template.id, 3);
    assert.equal(review!.body.data?.summary.READY, 3, JSON.stringify(review));
    assert.equal(send!.body.data?.counts.total, 3, JSON.stringify(send));
  });

  it("still refuses when the number of leads is not the one shown on the page", async () => {
    const template = await prepare("ai_adoption");
    assert.deepEqual((await requests("ai_adoption", template.id, 2)).map((a) => a.status), [409, 409]);
  });

  it("stays impossible in the main CRM", async () => {
    const template = await prepare("main");
    for (const answer of await requests("main", template.id, 3)) assert.match(JSON.stringify(answer.body), /at least one filter/);
    assert.equal(await mainClient.whatsAppCampaign.count(), 0);
  });
});

describe("forEachWorkspace", () => {
  it("runs main, then AI Adoption, one after the other - also when called from an AI Adoption request", async () => {
    const steps: string[] = [];
    const results = await on("ai_adoption", () => forEachWorkspace("test job", async (side) => {
      steps.push(`${side} on ${currentWorkspace()}`);
      await new Promise((done) => setTimeout(done, 10));
      steps.push(`${side} done`);
      return side.length;
    }));
    assert.deepEqual(steps, ["main on main", "main done", "ai_adoption on ai_adoption", "ai_adoption done"]);
    assert.deepEqual(results, { main: 4, ai_adoption: 11 });
  });
  for (const broken of SIDES) {
    it(`a failure on ${broken} does not stop the other side`, async () => {
      const other = SIDES.find((side) => side !== broken)!;
      const results = await forEachWorkspace("test job", async (side) => {
        if (side === broken) throw new Error("broken");
        return "ok";
      });
      assert.deepEqual(results, { [other]: "ok" });
    });
  }
  it("is main only while AI Adoption is off", async () => {
    setAiAdoptionClient(null);
    assert.deepEqual(await forEachWorkspace("test job", async (side) => side), { main: "main" });
  });
});

describe("lead imports", () => {
  const CSV = "Customer Name,Phone Number\nAsha,9811111111\nBina,9822222222\nChitra,9833333333\n";
  const api = async (method: string, path: string, body?: FormData | object) => {
    const token = signToken({ sub: users.ai_adoption, role: "ADMIN", username: "ai_adaption", ws: "ai_adoption" } as never);
    const form = body instanceof FormData;
    const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, ...(form ? {} : { "content-type": "application/json" }) }, body: form ? body : JSON.stringify(body ?? {}) });
    const json = (await response.json()) as { data: any };
    assert.ok(response.ok, `${path}: ${JSON.stringify(json)}`);
    return json.data;
  };
  const upload = async (): Promise<string> => {
    const form = new FormData();
    form.set("file", new Blob([CSV], { type: "text/csv" }), "customers.csv");
    return (await api("POST", "/lead/leads/import/file", form)).batchId;
  };
  const finished = (id: string) => until(async () => (await ai.leadImportBatch.findUniqueOrThrow({ where: { id } })).status === "COMMITTED", "the import");
  const leads = async () => ({ main: await mainClient.lead.count(), ai: (await ai.lead.findMany({ orderBy: { firstName: "asc" } })).map((lead) => lead.firstName) });

  it("started by AI Adoption creates the leads there only", async () => {
    const id = await upload();
    await api("POST", `/lead/leads/import/${id}/start`);
    await finished(id);
    assert.deepEqual(await leads(), { main: 0, ai: ["Asha", "Bina", "Chitra"] });
  });

  it("cut short by a restart continues on its own side and creates nothing twice", async () => {
    const id = await upload();
    await on("ai_adoption", async () => {
      const batch = await prisma.leadImportBatch.update({ where: { id }, data: { status: "PROCESSING", startedAt: new Date() } });
      const rows = await prisma.leadImportRow.findMany({ where: { batchId: id }, orderBy: { id: "asc" }, take: 2, select: { id: true, rowNumber: true, data: true } });
      const { mapping } = batch.columnMapping as { mapping: never };
      await prisma.$transaction((tx) => processChunk(tx, { batchId: id, mapping, segmentId: null, uploaderId: users.ai_adoption, uploaderRole: "ADMIN" }, rows, new Map()));
    });
    assert.equal((await leads()).ai.length, 2);
    assert.equal(await resumeInterruptedImports(), 1);
    await finished(id);
    assert.deepEqual(await leads(), { main: 0, ai: ["Asha", "Bina", "Chitra"] });
  });
});

/** A send job (bulk or campaign) with `count` waiting customers. */
async function addJob(side: Workspace, count: number, data: { kind: "LEAD_BULK" | "CAMPAIGN"; status: "RUNNING" | "SCHEDULED"; scheduledAt?: Date }) {
  return on(side, async () => {
    const template = await prisma.whatsAppTemplate.create({ data: { name: `hello_${randomUUID().slice(0, 8)}`, provider: "META", language: "en", category: "UTILITY", body: "Hello", variables: [], status: "APPROVED" } });
    const job = await prisma.whatsAppCampaign.create({ data: { name: side, templateId: template.id, createdById: users[side], filters: {}, config: { manualValues: {} }, recipientCount: count, ...data } });
    const recipients = [];
    for (let i = 0; i < count; i++) {
      const mobile = `+91${side === "main" ? "98" : "97"}${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
      const lead = await prisma.lead.create({ data: { leadNumber: randomUUID().slice(0, 12), firstName: side, mobile, normalizedMobile: mobile } });
      recipients.push(await prisma.whatsAppCampaignRecipient.create({ data: { campaignId: job.id, leadId: lead.id } }));
    }
    return { id: job.id, template, recipients };
  });
}
const state = (side: Workspace, id: string) => on(side, async () => {
  const job = await prisma.whatsAppCampaign.findUniqueOrThrow({ where: { id }, include: { recipients: true } });
  return { job: job.status, recipients: job.recipients.map((r) => r.status), reasons: job.recipients.map((r) => r.failureReason).filter(Boolean), messages: await prisma.whatsAppMessage.count({ where: { direction: "OUTBOUND" } }) };
});
const done = (count: number) => ({ job: "COMPLETED", recipients: Array(count).fill("SENT"), reasons: [], messages: count });

describe("bulk sends", () => {
  it("one sweep sends both sides' messages once each, on the main CRM's number, never two at the same time", async () => {
    const jobs = { main: await addJob("main", 3, { kind: "LEAD_BULK", status: "RUNNING" }), ai_adoption: await addJob("ai_adoption", 2, { kind: "LEAD_BULK", status: "RUNNING" }) };
    const scheduler = startLeadBulkScheduler();
    try {
      await on("ai_adoption", () => scheduler.tick()); // as when an AI Adoption request started it
      await scheduler.tick();
    } finally {
      scheduler.stop();
    }
    assert.deepEqual(await state("main", jobs.main.id), done(3));
    assert.deepEqual(await state("ai_adoption", jobs.ai_adoption.id), done(2));
    assert.deepEqual(sends.map((send) => send.side), ["main", "main", "main", "ai_adoption", "ai_adoption"]);
    assert.equal(new Set(sends.map((send) => send.to)).size, 5);
    assert.ok(sends.every((send) => send.url.includes("/MAIN-PHONE-ID/")));
    sends.slice(1).forEach((send, i) => assert.ok(send.start - sends[i]!.start >= 60, `sends ${i} and ${i + 1} started ${send.start - sends[i]!.start} ms apart`)); // the pace of one side alone: 100 ms, less what the database work before each request varies
  });

  it("on shutdown finishes the message being sent, starts no other, and leaves the rest for the next start", async () => {
    const { id } = await addJob("ai_adoption", 3, { kind: "LEAD_BULK", status: "RUNNING" });
    const scheduler = startLeadBulkScheduler();
    let drained: Promise<void> | undefined;
    duringSend = async () => void (drained ??= scheduler.drain());
    await scheduler.tick();
    await drained;
    assert.deepEqual((await state("ai_adoption", id)).recipients.sort(), ["PENDING", "PENDING", "SENT"]);
    duringSend = async () => {};
    const next = startLeadBulkScheduler();
    await next.tick();
    next.stop();
    assert.deepEqual(await state("ai_adoption", id), done(3));
    assert.equal(sends.length, 3);
  });

  it("a message saved just before a restart is settled on its side, not sent again", async () => {
    const { id, template, recipients } = await addJob("ai_adoption", 1, { kind: "LEAD_BULK", status: "RUNNING" });
    const attemptedAt = new Date(Date.now() - 5 * 60_000);
    await ai.whatsAppMessage.create({ data: { provider: "META", providerMessageId: "SAVED", direction: "OUTBOUND", messageType: "TEMPLATE", status: "SENT", leadId: recipients[0]!.leadId, templateId: template.id, createdAt: attemptedAt } });
    await ai.whatsAppCampaignRecipient.update({ where: { id: recipients[0]!.id }, data: { status: "CLAIMED", attemptedAt, attempts: 1 } });
    const scheduler = startLeadBulkScheduler();
    await scheduler.tick();
    scheduler.stop();
    assert.deepEqual(await state("ai_adoption", id), done(1));
    assert.equal(sends.length, 0);
  });

  it("a send started while the other side is sending begins right after it, not at the next sweep", async () => {
    await addJob("ai_adoption", 1, { kind: "LEAD_BULK", status: "RUNNING" });
    let late: string | undefined;
    duringSend = async () => {
      if (late) return;
      late = (await addJob("main", 1, { kind: "LEAD_BULK", status: "RUNNING" })).id;
      kickLeadBulk();
    };
    const scheduler = startLeadBulkScheduler();
    try {
      await scheduler.tick();
      await until(async () => (await state("main", late!)).job === "COMPLETED", "the send started during the other side's", 3_000);
    } finally {
      scheduler.stop();
    }
    assert.deepEqual(sends.map((send) => send.side), ["ai_adoption", "main"]);
  });
});

describe("campaigns", () => {
  it("write to a phone number once, however many leads have it", async () => {
    for (const side of SIDES) {
      const admin = { id: users[side], role: "ADMIN" as const, username: side };
      await on(side, async () => {
        for (const [i, mobile] of ["+919811111111", "9811111111", "+919822222222"].entries()) await prisma.lead.create({ data: { leadNumber: `D${i}`, firstName: `D${i}`, mobile, normalizedMobile: mobile, lifecycleStage: "CUSTOMER" } });
        const preview = await new WhatsAppCampaignService().previewAudience(admin, {});
        assert.deepEqual([preview.count, preview.excludedDuplicatePhone], [2, 1], side);
      });
    }
  });

  it("reach every AI Adoption lead (nobody orders there), and New Chat finds them; on main both stay limited to customers who ordered", async () => {
    for (const [side, expected] of [["main", ["Ordered"]], ["ai_adoption", ["Imported", "Ordered"]]] as const) {
      const admin = { id: users[side], role: "ADMIN" as const, username: side };
      await on(side, async () => {
        for (const [firstName, more] of [["Imported", {}], ["Ordered", { lifecycleStage: "CUSTOMER" }], ["Deleted", { workingStatus: "DEACTIVATED" }]] as const) await prisma.lead.create({ data: { leadNumber: firstName, firstName, mobile: `98${firstName.length}1111111`, normalizedMobile: `+9198${firstName.length}1111111`, ...more } });
        const audience = await new WhatsAppCampaignService().resolveAudience(admin, {});
        assert.deepEqual(audience.matched.map((c) => c.name).sort(), expected, side);
        const found = await new CustomersService().listCustomers(admin, { page: 1, pageSize: 10, search: "Imported" });
        assert.equal(found.items.length, side === "main" ? 0 : 1, side);
      });
    }
  });

  it("a scheduled AI Adoption campaign starts, sends through the main CRM's Meta number and completes on its side", async () => {
    const { id } = await addJob("ai_adoption", 2, { kind: "CAMPAIGN", status: "SCHEDULED", scheduledAt: new Date(Date.now() - 1000) });
    const scheduler = startCampaignScheduler();
    await scheduler.tick();
    scheduler.stop();
    assert.deepEqual(await state("ai_adoption", id), done(2));
    assert.ok(sends.length === 2 && sends.every((send) => send.side === "ai_adoption" && send.url.includes("/MAIN-PHONE-ID/")));
    assert.equal(await mainClient.whatsAppMessage.count(), 0);
    assert.equal(await ai.activity.count({ where: { type: "WHATSAPP_CAMPAIGN_COMPLETED" } }), 1);
  });

  it("main campaigns still do not use Meta", async () => {
    const { id } = await addJob("main", 1, { kind: "CAMPAIGN", status: "RUNNING" });
    const scheduler = startCampaignScheduler();
    await scheduler.tick();
    scheduler.stop();
    assert.deepEqual((await state("main", id)).reasons, ["WhatsApp is not configured"]);
    assert.equal(sends.length, 0);
  });
});
