// All Leads bulk template send, end to end on real tables (isolated crm_iso only; every row created here is removed afterwards). The Meta provider is a fake: nothing is ever sent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { signToken } from "../../lib/jwt.js";
import { Role, WhatsAppTemplateStatus } from "../../../generated/prisma/enums.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import { requestId } from "../../middlewares/requestId.js";
import routes from "../../routes.js";
import type { AuthUser } from "../../middlewares/auth.js";
import { WhatsAppSendError } from "./whatsapp.provider.js";
import type { WhatsAppProvider } from "./whatsapp.provider.js";
import WhatsAppMessagingService from "./whatsapp.messaging.service.js";
import WhatsAppLeadBulkService from "./whatsapp.lead-bulk.service.js";
import { STALE_CLAIM_MS, backoffMs, tickLeadBulk } from "./whatsapp.lead-bulk.worker.js";
import WhatsAppService from "./whatsapp.service.js";
import { MARKETING_LIMIT_LABEL } from "./whatsapp.marketing-limit.js";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "")) throw new Error("GUARD: this test only runs against the isolated database");

const tag = randomUUID().slice(0, 6);
const uid = () => randomUUID();
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const createdLeadIds: string[] = [];
const createdTemplateIds: string[] = [];
let segmentId = "";
let server: Server;
let base = "";

const asUser = (key: string, role: Role): AuthUser => ({ id: ids[key]!, username: `lb-${tag}-${key}`, role } as AuthUser);

async function makeUser(key: string, role: Role, reportingManagerId?: string) {
  const username = `lb-${tag}-${key}`;
  const u = await prisma.user.create({ data: { name: `LB ${key} ${tag}`, username, role, ...(reportingManagerId ? { reportingManagerId } : {}) }, select: { id: true } });
  ids[key] = u.id;
  tokens[key] = signToken({ sub: u.id, role, username } as never);
}

let phoneSeq = 0;
const nextPhone = () => `+9199${String(Math.floor(Math.random() * 90) + 10)}${String(1_000_000 + phoneSeq++).slice(-6)}`;
async function makeLead(data: { firstName: string; ownerId?: string | null; managerId?: string | null; normalizedMobile?: string | null; segment?: boolean; workingStatus?: "NEW" | "DEACTIVATED" }) {
  const mobile = data.normalizedMobile === undefined ? nextPhone() : data.normalizedMobile;
  const lead = await prisma.lead.create({
    data: { leadNumber: `LB-${tag}-${uid().slice(0, 8)}`, firstName: data.firstName, mobile, normalizedMobile: mobile, ownerId: data.ownerId ?? null, assignedManagerId: data.managerId ?? null, workingStatus: data.workingStatus ?? "NEW", ...(data.segment ? { segments: { create: { segmentId } } } : {}) },
    select: { id: true },
  });
  createdLeadIds.push(lead.id);
  return lead.id;
}

async function makeTemplate(overrides: Record<string, unknown> = {}) {
  const t = await prisma.whatsAppTemplate.create({
    data: { name: `dist_${uid().slice(0, 8)}`, provider: "META", language: "en", category: "MARKETING", body: "Namashkar {{distributor_name}} Ji, can we call you today?", variables: ["distributor_name"], status: "APPROVED", ...overrides } as never,
    select: { id: true, name: true },
  });
  createdTemplateIds.push(t.id);
  return t;
}

interface Fake {
  provider: WhatsAppProvider;
  calls: { to: string; params: string[] }[];
  failFor: Map<string, string>;
  throttleOnce: { left: number };
  /** Numbers Meta refuses with error 131049 (marketing limit), as the real HTTP 400 envelope. */
  limitFor: Set<string>;
}
function fakeMeta(): Fake {
  const calls: Fake["calls"] = [];
  const failFor = new Map<string, string>();
  const throttleOnce = { left: 0 };
  const limitFor = new Set<string>();
  const provider: WhatsAppProvider = {
    id: "META",
    sendTemplateMessage: async (input) => {
      calls.push({ to: input.to, params: input.params });
      if (throttleOnce.left > 0) {
        throttleOnce.left--;
        throw new WhatsAppSendError("Meta Cloud API rejected the template message (HTTP 429): rate limit hit", undefined, false);
      }
      if (limitFor.has(input.to)) throw new WhatsAppSendError("Meta Cloud API rejected the template message (HTTP 400): (#131049) This message was not delivered to maintain healthy ecosystem engagement. — code 131049", { error: { message: "(#131049) This message was not delivered to maintain healthy ecosystem engagement.", type: "OAuthException", code: 131049, fbtrace_id: "TRACE1" } }, false);
      const fail = failFor.get(input.to);
      if (fail) throw new WhatsAppSendError(fail, undefined, false);
      return { providerMessageId: `wamid-${uid()}`, raw: {} };
    },
    verifyWebhook: () => true,
    parseIncomingWebhook: () => [],
    parseDeliveryStatusWebhook: () => [],
    listTemplates: async () => ({ supported: false, reason: "n/a" }),
  };
  return { provider, calls, failFor, throttleOnce, limitFor };
}
const messagingFor = (f: Fake) => new WhatsAppMessagingService(prisma, () => null, async () => f.provider);
const svcFor = (f: Fake) => new WhatsAppLeadBulkService(prisma, messagingFor(f));
const NOT_APPROVED = Object.values(WhatsAppTemplateStatus).filter((v) => v !== "APPROVED");
const noSleep = async () => {};

async function call(who: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  let json: any = null;
  try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json };
}

let teamLeads: string[] = [];
let otherTeamLeads: string[] = [];

before(async () => {
  await makeUser("admin", Role.ADMIN);
  await makeUser("hr", Role.HR);
  await makeUser("m1", Role.MANAGER);
  await makeUser("m2", Role.MANAGER);
  await makeUser("tele1", Role.SALESPERSON, ids.m1);
  await makeUser("tele2", Role.SALESPERSON, ids.m2);
  segmentId = (await prisma.segment.create({ data: { name: `Distributors ${tag}`, nameKey: `distributors ${tag}` }, select: { id: true } })).id;
  // 25 distributor leads in manager 1's team (more than one page of 20), 4 in manager 2's team
  for (let i = 0; i < 25; i++) teamLeads.push(await makeLead({ firstName: `Dist${i}`, ownerId: ids.tele1, managerId: ids.m1, segment: true }));
  for (let i = 0; i < 4; i++) otherTeamLeads.push(await makeLead({ firstName: `Other${i}`, ownerId: ids.tele2, managerId: ids.m2, segment: true }));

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
  const jobIds = jobs.map((j) => j.id);
  await prisma.whatsAppCampaignRecipient.deleteMany({ where: { campaignId: { in: jobIds } } });
  await prisma.whatsAppCampaign.deleteMany({ where: { id: { in: jobIds } } });
  await prisma.activity.deleteMany({ where: { leadId: { in: createdLeadIds } } });
  await prisma.whatsAppMessage.deleteMany({ where: { leadId: { in: createdLeadIds } } });
  await prisma.whatsAppConversation.deleteMany({ where: { leadId: { in: createdLeadIds } } });
  await prisma.communicationPreference.deleteMany({ where: { leadId: { in: createdLeadIds } } });
  await prisma.leadSegment.deleteMany({ where: { leadId: { in: createdLeadIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: createdLeadIds } } });
  await prisma.whatsAppTemplate.deleteMany({ where: { id: { in: createdTemplateIds } } });
  await prisma.segment.deleteMany({ where: { id: segmentId } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
  await prisma.$disconnect();
});

describe("who may use it", () => {
  it("Admin and Manager can preview; Telecaller, HR and anonymous cannot", async () => {
    const t = await makeTemplate();
    const body = { filter: { segmentId }, templateId: t.id };
    // past the role gate (Meta itself is not configured in this test database, so the service answers 503 rather than 200)
    for (const who of ["admin", "m1"]) assert.ok([200, 503].includes((await call(who, "POST", "/whatsapp/lead-bulk/preview", body)).status), who);
    for (const who of ["tele1", "hr"]) assert.equal((await call(who, "POST", "/whatsapp/lead-bulk/preview", body)).status, 403, who);
    assert.equal((await call(null, "POST", "/whatsapp/lead-bulk/preview", body)).status, 401);
    for (const who of ["tele1", "hr"]) {
      assert.equal((await call(who, "POST", "/whatsapp/lead-bulk/jobs", { ...body, idempotencyKey: uid() })).status, 403, who);
      assert.equal((await call(who, "GET", "/whatsapp/lead-bulk/jobs")).status, 403, who);
    }
  });

  it("refuses an unfiltered selection and a body with both ids and a filter", async () => {
    const t = await makeTemplate();
    assert.equal((await call("admin", "POST", "/whatsapp/lead-bulk/preview", { filter: {}, templateId: t.id })).status, 400);
    assert.equal((await call("admin", "POST", "/whatsapp/lead-bulk/preview", { filter: { segmentId }, leadIds: [teamLeads[0]], templateId: t.id })).status, 400);
  });
});

describe("selection and scope", () => {
  it("a filter selects ALL matching leads across pages (25 > page of 20); a Manager only their own team's", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const admin = await svcFor(f).preview(asUser("admin", Role.ADMIN), { filter: { segmentId }, templateId: t.id });
    assert.equal(admin.totalMatched, 29);
    assert.equal(admin.summary.READY, 29);
    const m1 = await svcFor(f).preview(asUser("m1", Role.MANAGER), { filter: { segmentId }, templateId: t.id });
    assert.equal(m1.totalMatched, 25);
    const m2 = await svcFor(f).preview(asUser("m2", Role.MANAGER), { filter: { segmentId }, templateId: t.id });
    assert.equal(m2.totalMatched, 4);
  });

  it("explicit ids outside the Manager's scope are dropped, never messaged", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const p = await svcFor(f).preview(asUser("m1", Role.MANAGER), { leadIds: [teamLeads[0]!, otherTeamLeads[0]!], templateId: t.id });
    assert.equal(p.totalMatched, 1);
  });

  it("a changed selection (expectedTotal mismatch) is refused and sends nothing", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    await assert.rejects(() => svcFor(f).createJob(asUser("m1", Role.MANAGER), { filter: { segmentId }, templateId: t.id, expectedTotal: 20, idempotencyKey: uid() }), /changed/);
    assert.equal(f.calls.length, 0);
  });
});

describe("template rules", () => {
  it("only APPROVED Meta templates without order-only variables", async () => {
    const f = fakeMeta();
    const s = svcFor(f);
    const u = asUser("admin", Role.ADMIN);
    for (const status of NOT_APPROVED) {
      const t = await makeTemplate({ status });
      await assert.rejects(() => s.preview(u, { filter: { segmentId }, templateId: t.id }), /./, status);
    }
    const aisensy = await makeTemplate({ provider: "AISENSY" });
    await assert.rejects(() => s.preview(u, { filter: { segmentId }, templateId: aisensy.id }), /Meta/);
    const orderOnly = await makeTemplate({ body: "Order {{order_number}}", variables: ["order_number"] });
    await assert.rejects(() => s.preview(u, { filter: { segmentId }, templateId: orderOnly.id }), /order details/);
  });

  it("a manual variable must be supplied before anything can be sent", async () => {
    const f = fakeMeta();
    const t = await makeTemplate({ body: "Hi {{distributor_name}}, call {{helpline}}", variables: ["distributor_name", "helpline"] });
    const u = asUser("admin", Role.ADMIN);
    const p = await svcFor(f).preview(u, { filter: { segmentId }, templateId: t.id });
    assert.deepEqual(p.requiredManual, ["helpline"]);
    await assert.rejects(() => svcFor(f).createJob(u, { filter: { segmentId }, templateId: t.id, idempotencyKey: uid() }), /helpline/);
    const ok = await svcFor(f).preview(u, { filter: { segmentId }, templateId: t.id, manualValues: { helpline: "+91 86556 11701" } });
    assert.equal(ok.summary.READY, 29);
    assert.match(ok.samples[0]!.body, /\+91 86556 11701/);
  });
});

describe("variable mapping and exclusions", () => {
  it("distributor_name resolves to the lead's name; unresolvable / invalid / opted-out / deactivated / duplicate leads are listed, never sent", async () => {
    const segLeads = {
      noName: await makeLead({ firstName: "", ownerId: ids.tele1, managerId: ids.m1, segment: true }),
      noPhone: await makeLead({ firstName: "NoPhone", ownerId: ids.tele1, managerId: ids.m1, normalizedMobile: null, segment: true }),
      optedOut: await makeLead({ firstName: "OptOut", ownerId: ids.tele1, managerId: ids.m1, segment: true }),
      dead: await makeLead({ firstName: "Gone", ownerId: ids.tele1, managerId: ids.m1, segment: true, workingStatus: "DEACTIVATED" }),
    };
    const dupPhone = nextPhone();
    const dup1 = await makeLead({ firstName: "DupA", ownerId: ids.tele1, managerId: ids.m1, normalizedMobile: dupPhone, segment: true });
    const dup2 = await makeLead({ firstName: "DupB", ownerId: ids.tele1, managerId: ids.m1, normalizedMobile: dupPhone, segment: true });
    await prisma.communicationPreference.create({ data: { leadId: segLeads.optedOut, channel: "WHATSAPP", status: "OPTED_OUT" } });

    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("m1", Role.MANAGER);
    const p = await svcFor(f).preview(u, { filter: { segmentId }, templateId: t.id });
    const status = (id: string) => p.affected.find((a) => a.leadId === id)?.status;
    assert.equal(status(segLeads.noName), "MISSING_VARIABLE");
    assert.equal(status(segLeads.noPhone), "INVALID_PHONE");
    assert.equal(status(segLeads.optedOut), "OPTED_OUT");
    assert.equal(status(segLeads.dead), "CUSTOMER_DEACTIVATED");
    assert.equal([dup1, dup2].filter((d) => status(d) === "DUPLICATE_PHONE").length, 1, "exactly one of two leads sharing a phone is excluded");
    assert.match(p.samples[0]!.body, /^Namashkar \S+ Ji/);

    // a fallback makes the name-less lead sendable, and the fallback is what is sent
    const withFallback = await svcFor(f).preview(u, { filter: { segmentId }, templateId: t.id, fallbackValues: { distributor_name: "Sir/Madam" } });
    assert.equal(withFallback.affected.find((a) => a.leadId === segLeads.noName), undefined);

    const job = await svcFor(f).createJob(u, { filter: { segmentId }, templateId: t.id, fallbackValues: { distributor_name: "Sir/Madam" }, idempotencyKey: uid() });
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    const noNameMsg = await prisma.whatsAppMessage.findFirst({ where: { leadId: segLeads.noName }, select: { body: true } });
    assert.match(noNameMsg!.body!, /Namashkar Sir\/Madam Ji/);
    for (const blocked of [segLeads.noPhone, segLeads.optedOut, segLeads.dead]) assert.equal(await prisma.whatsAppMessage.count({ where: { leadId: blocked } }), 0);
    assert.equal(job.counts.skipped, 4); // no phone, opted out, deactivated, one duplicate phone
  });
});

describe("a bulk job", () => {
  it("sends every ready lead exactly once, as the starting user, paced, and flags ONE conversation per lead", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("m2", Role.MANAGER);
    const job = await svcFor(f).createJob(u, { filter: { segmentId, salespersonId: ids.tele2 }, templateId: t.id, idempotencyKey: uid() });
    assert.equal(job.counts.total, 4);
    const sleeps: number[] = [];
    const r = await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: async (ms) => void sleeps.push(ms), intervalMs: 100 });
    assert.equal(r.sent, 4);
    assert.equal(f.calls.length, 4);
    assert.ok(sleeps.length >= 4 && sleeps.every((ms) => ms > 0 && ms <= 100), "each send is spaced out (<= 10 per second)");
    const msgs = await prisma.whatsAppMessage.findMany({ where: { leadId: { in: otherTeamLeads } }, select: { sentById: true, templateId: true, status: true, providerMessageId: true, direction: true } });
    assert.equal(msgs.length, 4);
    for (const m of msgs) {
      assert.equal(m.sentById, ids.m2);
      assert.equal(m.templateId, t.id);
      assert.equal(m.direction, "OUTBOUND");
      assert.equal(m.status, "SENT"); // submitted to Meta - NOT delivered
      assert.ok(m.providerMessageId);
    }
    const convs = await prisma.whatsAppConversation.findMany({ where: { leadId: { in: otherTeamLeads } }, select: { leadId: true, distributorSince: true } });
    assert.equal(convs.length, 4);
    assert.ok(convs.every((c) => c.distributorSince));

    const done = await svcFor(f).getProgress(u, job.id);
    assert.equal(done.status, "COMPLETED");
    assert.deepEqual({ pending: done.counts.pending, submitted: done.counts.submitted, delivered: done.counts.delivered, read: done.counts.read, failed: done.counts.failed }, { pending: 0, submitted: 4, delivered: 0, read: 0, failed: 0 });

    // a second, different template to the same people reuses the same conversations
    const t2 = await makeTemplate({ body: "Reminder {{distributor_name}}", variables: ["distributor_name"] });
    await svcFor(f).createJob(u, { filter: { segmentId, salespersonId: ids.tele2 }, templateId: t2.id, idempotencyKey: uid() });
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(await prisma.whatsAppConversation.count({ where: { leadId: { in: otherTeamLeads } } }), 4, "no duplicate conversations");
    assert.equal(await prisma.whatsAppMessage.count({ where: { leadId: { in: otherTeamLeads } } }), 8);
  });

  it("delivery states come from Meta's webhook updates, never assumed: submitted vs delivered vs read", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads = [await makeLead({ firstName: "S1", segment: false }), await makeLead({ firstName: "S2" }), await makeLead({ firstName: "S3" })];
    const job = await svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: uid() });
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    await prisma.whatsAppMessage.updateMany({ where: { leadId: leads[0] }, data: { status: "DELIVERED", deliveredAt: new Date() } });
    await prisma.whatsAppMessage.updateMany({ where: { leadId: leads[1] }, data: { status: "READ", readAt: new Date() } });
    const p = await svcFor(f).getProgress(u, job.id);
    assert.deepEqual({ submitted: p.counts.submitted, delivered: p.counts.delivered, read: p.counts.read }, { submitted: 1, delivered: 1, read: 1 });
    const rows = await svcFor(f).listRecipients(u, job.id, { page: 1, pageSize: 10, status: "DELIVERED" });
    assert.equal(rows.items.length, 1);
  });

  it("one failing recipient does not stop the rest, and is reported with its reason", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads: string[] = [];
    for (let i = 0; i < 5; i++) leads.push(await makeLead({ firstName: `P${i}` }));
    const bad = await prisma.lead.findUniqueOrThrow({ where: { id: leads[2]! }, select: { normalizedMobile: true } });
    f.failFor.set(bad.normalizedMobile!, "Meta Cloud API rejected the template message (HTTP 400): number is not on WhatsApp");
    const job = await svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: uid() });
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    const p = await svcFor(f).getProgress(u, job.id);
    assert.equal(p.status, "COMPLETED");
    assert.equal(p.counts.failed, 1);
    assert.equal(p.counts.submitted, 4);
    assert.match(p.reasons[0]!.reason, /not on WhatsApp/);
    assert.equal(f.calls.length, 5, "a definite refusal (HTTP 400) is not retried");
    const failedConv = await prisma.whatsAppConversation.findUnique({ where: { leadId: leads[2]! }, select: { distributorSince: true } });
    assert.equal(failedConv, null, "a failed send does not create a distributor conversation");
  });

  it("Meta throttling pauses the job with exponential backoff and resumes without losing or duplicating anyone", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads: string[] = [];
    for (let i = 0; i < 4; i++) leads.push(await makeLead({ firstName: `T${i}` }));
    const job = await svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: uid() });
    f.throttleOnce.left = 1;
    let clock = Date.now();
    const deps = { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0, now: () => new Date(clock) };
    const first = await tickLeadBulk(prisma, deps);
    assert.equal(first.throttled, 1);
    assert.equal(first.sent, 0);
    assert.ok(first.resumeAt && first.resumeAt.getTime() >= clock + backoffMs(0));
    const paused = await svcFor(f).getProgress(u, job.id);
    assert.ok(paused.pausedUntil, "the job reports it is paused");
    assert.equal(paused.counts.pending, 4);

    // still paused: nothing happens
    clock += 1000;
    assert.equal((await tickLeadBulk(prisma, deps)).sent, 0);
    // after the backoff it resumes and finishes
    clock += backoffMs(0) + 1000;
    const resumed = await tickLeadBulk(prisma, deps);
    assert.equal(resumed.sent, 4);
    const done = await svcFor(f).getProgress(u, job.id);
    assert.equal(done.status, "COMPLETED");
    assert.equal(done.counts.submitted, 4);
    assert.equal(await prisma.whatsAppMessage.count({ where: { leadId: { in: leads }, status: "SENT" } }), 4, "each lead got exactly one accepted message");
    assert.ok(backoffMs(1) > backoffMs(0) && backoffMs(30) <= 10 * 60_000);
  });

  it("a restart mid-job: a recipient whose message was already recorded is NEVER sent again; one that never reached Meta is", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads: string[] = [];
    for (let i = 0; i < 3; i++) leads.push(await makeLead({ firstName: `R${i}` }));
    const job = await svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: uid() });
    const long = new Date(Date.now() - STALE_CLAIM_MS - 60_000);
    // lead 0: Meta accepted it (message row exists) but the worker died before updating the recipient
    const accepted = await prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid-${uid()}`, direction: "OUTBOUND", messageType: "TEMPLATE", status: "SENT", leadId: leads[0]!, templateId: t.id, createdAt: new Date(long.getTime() + 500) } });
    await prisma.whatsAppCampaignRecipient.updateMany({ where: { campaignId: job.id, leadId: leads[0]! }, data: { status: "CLAIMED", attemptedAt: long, attempts: 1 } });
    // lead 1: claimed, then the process died before anything reached Meta
    await prisma.whatsAppCampaignRecipient.updateMany({ where: { campaignId: job.id, leadId: leads[1]! }, data: { status: "CLAIMED", attemptedAt: long, attempts: 1 } });

    const r = await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(r.recovered, 2);
    const sentTo = f.calls.map((c) => c.to);
    const p0 = await prisma.lead.findUniqueOrThrow({ where: { id: leads[0]! }, select: { normalizedMobile: true } });
    assert.ok(!sentTo.includes(p0.normalizedMobile!), "lead 0 was not messaged again");
    assert.equal(f.calls.length, 2, "only leads 1 and 2 were sent");
    const rec0 = await prisma.whatsAppCampaignRecipient.findFirstOrThrow({ where: { campaignId: job.id, leadId: leads[0]! }, select: { status: true, whatsAppMessageId: true } });
    assert.equal(rec0.status, "SENT");
    assert.equal(rec0.whatsAppMessageId, accepted.id);
    assert.equal((await svcFor(f).getProgress(u, job.id)).status, "COMPLETED");
  });

  it("a double click / retried request with the same key creates ONE job and sends once", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads: string[] = [];
    for (let i = 0; i < 3; i++) leads.push(await makeLead({ firstName: `D${i}` }));
    const key = uid();
    const [a, b] = await Promise.all([svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: key }), svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: key })]);
    assert.equal(a.id, b.id);
    assert.equal(await prisma.whatsAppCampaign.count({ where: { idempotencyKey: key } }), 1);
    await assert.rejects(() => svcFor(f).createJob(asUser("m1", Role.MANAGER), { leadIds: leads, templateId: t.id, idempotencyKey: key }), /already used/);
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(f.calls.length, 3);
    // a different confirmation of the same template to the same people within 24h is held back
    const again = await svcFor(f).preview(u, { leadIds: leads, templateId: t.id });
    assert.equal(again.summary.RECENTLY_SENT, 3);
  });

  it("cancel stops the job: nothing more is sent and unsent recipients are reported as skipped", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads: string[] = [];
    for (let i = 0; i < 3; i++) leads.push(await makeLead({ firstName: `C${i}` }));
    const job = await svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: uid() });
    const c = await svcFor(f).cancelJob(u, job.id);
    assert.equal(c.status, "CANCELLED");
    assert.equal(c.counts.skipped, 3);
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(f.calls.length, 0);
  });

  it("a template that stops being approved mid-job stops the job cleanly", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads = [await makeLead({ firstName: "X1" }), await makeLead({ firstName: "X2" })];
    const job = await svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: uid() });
    await prisma.whatsAppTemplate.update({ where: { id: t.id }, data: { status: NOT_APPROVED[0] as never } });
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    const p = await svcFor(f).getProgress(u, job.id);
    assert.equal(p.status, "FAILED");
    assert.match(p.failureReason ?? "", /no longer approved/);
    assert.equal(f.calls.length, 0);
  });

  it("a Manager sees only their own jobs; the Admin sees all; the Campaigns list never shows bulk jobs", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const job = await svcFor(f).createJob(asUser("m1", Role.MANAGER), { leadIds: [await makeLead({ firstName: "V1", managerId: ids.m1 })], templateId: t.id, idempotencyKey: uid() });
    assert.equal((await call("m1", "GET", `/whatsapp/lead-bulk/jobs/${job.id}`)).status, 200);
    assert.equal((await call("m2", "GET", `/whatsapp/lead-bulk/jobs/${job.id}`)).status, 404);
    assert.equal((await call("admin", "GET", `/whatsapp/lead-bulk/jobs/${job.id}`)).status, 200);
    const campaigns = await call("admin", "GET", "/whatsapp/campaigns?pageSize=100");
    assert.equal(campaigns.status, 200);
    assert.ok(!JSON.stringify(campaigns.json).includes(job.id));
  });
});

describe("Meta error 131049 (marketing limit)", () => {
  // The worker sweeps every RUNNING bulk job; earlier tests leave some unprocessed, so settle them before counting this suite's provider calls.
  before(async () => {
    await prisma.whatsAppCampaignRecipient.updateMany({ where: { status: { in: ["PENDING", "CLAIMED"] }, campaign: { kind: "LEAD_BULK", status: "RUNNING", createdById: { in: Object.values(ids) } } }, data: { status: "SKIPPED", failureReason: "test cleanup" } });
    await prisma.whatsAppCampaign.updateMany({ where: { kind: "LEAD_BULK", status: "RUNNING", createdById: { in: Object.values(ids) } }, data: { status: "CANCELLED", cancelledAt: new Date() } });
  });

  const phoneOf = async (leadId: string) => (await prisma.lead.findUniqueOrThrow({ where: { id: leadId }, select: { normalizedMobile: true } })).normalizedMobile!;

  it("a refused recipient is FAILED with Meta's exact code and words, never retried, never marked delivered, and the rest of the campaign is sent", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads: string[] = [];
    for (let i = 0; i < 5; i++) leads.push(await makeLead({ firstName: `M${i}` }));
    f.limitFor.add(await phoneOf(leads[1]!));
    const job = await svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: uid() });
    const r = await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(r.throttled, 0, "not treated as a rate limit");
    assert.deepEqual(f.calls.map((c) => c.to).sort(), (await Promise.all(leads.map(phoneOf))).sort(), "asked Meta exactly once per recipient: no immediate retry");

    const p = await svcFor(f).getProgress(u, job.id);
    assert.equal(p.status, "COMPLETED", "the campaign kept running for everyone else");
    assert.equal(p.pausedUntil, null, "and was not paused");
    assert.deepEqual({ submitted: p.counts.submitted, failed: p.counts.failed, marketingLimited: p.counts.marketingLimited, delivered: p.counts.delivered }, { submitted: 4, failed: 1, marketingLimited: 1, delivered: 0 });

    const msg = await prisma.whatsAppMessage.findFirstOrThrow({ where: { leadId: leads[1]! }, select: { id: true, status: true, errorCode: true, errorMessage: true, failedAt: true, deliveredAt: true, sentAt: true } });
    assert.equal(msg.status, "FAILED");
    assert.equal(msg.errorCode, "131049");
    assert.match(msg.errorMessage ?? "", /131049/);
    assert.match(msg.errorMessage ?? "", /not delivered to maintain healthy ecosystem engagement/);
    assert.ok(msg.failedAt && !msg.deliveredAt && !msg.sentAt);
    assert.equal(await prisma.activity.count({ where: { leadId: leads[1]!, type: "WHATSAPP_FAILED" } }), 1, "audit trail written");

    const rec = await prisma.whatsAppCampaignRecipient.findFirstOrThrow({ where: { campaignId: job.id, leadId: leads[1]! }, select: { status: true, whatsAppMessageId: true, failureReason: true } });
    assert.equal(rec.status, "FAILED");
    assert.equal(rec.whatsAppMessageId, msg.id, "message id preserved on the recipient");
    assert.ok(rec.failureReason?.startsWith(MARKETING_LIMIT_LABEL));

    const rows = await svcFor(f).listRecipients(u, job.id, { page: 1, pageSize: 10, status: "FAILED" });
    assert.equal(rows.items.length, 1);
    assert.equal(rows.items[0]!.notDeliveredLabel, "Not delivered \u2013 Meta marketing limit");
    assert.equal(rows.items[0]!.errorCode, "131049");
    assert.equal(rows.items[0]!.status, "FAILED");
    assert.equal(await prisma.whatsAppConversation.findUnique({ where: { leadId: leads[1]! }, select: { id: true } }), null, "no conversation / distributor flag for an undelivered message");

    // more sweeps never touch it again
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(f.calls.length, 5);
  });

  it("the same refusal arriving as a Meta status webhook keeps the message id, webhook status and audit trail, and is shown the same way", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads = [await makeLead({ firstName: "W0" }), await makeLead({ firstName: "W1" })];
    const job = await svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: uid() });
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    const before = await prisma.whatsAppMessage.findFirstOrThrow({ where: { leadId: leads[0]! }, select: { id: true, providerMessageId: true } });

    const wa = new WhatsAppService(prisma);
    const event = { providerMessageId: before.providerMessageId!, status: "FAILED" as const, timestamp: new Date(), errorCode: "131049", errorMessage: "Message undeliverable \u2014 This message was not delivered to maintain healthy ecosystem engagement \u2014 code 131049" };
    await wa.recordStatusUpdate("META", event);
    await wa.recordStatusUpdate("META", event); // Meta redelivers webhooks

    const after = await prisma.whatsAppMessage.findUniqueOrThrow({ where: { id: before.id }, select: { id: true, providerMessageId: true, status: true, errorCode: true, errorMessage: true, failedAt: true, deliveredAt: true, sentAt: true } });
    assert.equal(after.providerMessageId, before.providerMessageId, "provider message id preserved");
    assert.equal(after.status, "FAILED");
    assert.equal(after.errorCode, "131049");
    assert.match(after.errorMessage ?? "", /healthy ecosystem engagement/);
    assert.ok(after.failedAt && after.sentAt && !after.deliveredAt, "sent time kept; never marked delivered");
    assert.equal(await prisma.activity.count({ where: { leadId: leads[0]!, type: "WHATSAPP_FAILED" } }), 1, "one audit entry, not one per redelivery");

    const p = await svcFor(f).getProgress(u, job.id);
    assert.deepEqual({ submitted: p.counts.submitted, delivered: p.counts.delivered, failed: p.counts.failed, marketingLimited: p.counts.marketingLimited }, { submitted: 1, delivered: 0, failed: 1, marketingLimited: 1 });
    const rows = await svcFor(f).listRecipients(u, job.id, { page: 1, pageSize: 10, status: "FAILED" });
    assert.equal(rows.items[0]!.notDeliveredLabel, MARKETING_LIMIT_LABEL);
    assert.match(rows.items[0]!.reason ?? "", new RegExp(`^${MARKETING_LIMIT_LABEL}`));
  });

  it("the recipient is held back from marketing sends for 24 h, is re-checked (not auto-resent) afterwards, and the template stays MARKETING", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const leads = [await makeLead({ firstName: "B0" }), await makeLead({ firstName: "B1" }), await makeLead({ firstName: "B2" })];
    const blockedPhone = await phoneOf(leads[0]!);
    f.limitFor.add(blockedPhone);
    await svcFor(f).createJob(u, { leadIds: [leads[0]!], templateId: t.id, idempotencyKey: uid() });
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    f.limitFor.clear();

    // a new send within 24 h: that lead is listed with the reason and not asked again; others are ready
    const pv = await svcFor(f).preview(u, { leadIds: leads, templateId: t.id });
    assert.equal(pv.summary.MARKETING_LIMITED, 1);
    assert.equal(pv.summary.READY, 2);
    assert.match(pv.affected.find((a) => a.leadId === leads[0])!.reason, new RegExp(`^${MARKETING_LIMIT_LABEL}`));
    const callsBefore = f.calls.length;
    const job2 = await svcFor(f).createJob(u, { leadIds: leads, templateId: t.id, idempotencyKey: uid() });
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(f.calls.length - callsBefore, 2, "only the two eligible leads were sent to");
    assert.ok(!f.calls.slice(callsBefore).some((c) => c.to === blockedPhone), "the held-back number was not contacted");
    assert.equal((await svcFor(f).getProgress(u, job2.id)).counts.skipped, 1);

    // blocked after the job was created (e.g. by another campaign): the worker re-checks before sending
    const late = await makeLead({ firstName: "B3" });
    const t2 = await makeTemplate();
    const job3 = await svcFor(f).createJob(u, { leadIds: [late], templateId: t2.id, idempotencyKey: uid() });
    await prisma.whatsAppMessage.create({ data: { provider: "META", direction: "OUTBOUND", messageType: "TEMPLATE", status: "FAILED", leadId: late, templateId: t.id, errorCode: "131049", errorMessage: "code 131049", failedAt: new Date() } });
    const c3 = f.calls.length;
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(f.calls.length, c3, "not sent");
    const late3 = await svcFor(f).listRecipients(u, job3.id, { page: 1, pageSize: 10, status: "SKIPPED" });
    assert.match(late3.items[0]!.reason ?? "", new RegExp(`^${MARKETING_LIMIT_LABEL}`));

    // a non-marketing template is not affected by the block
    const util = await makeTemplate({ category: "UTILITY" });
    assert.equal((await svcFor(f).preview(u, { leadIds: [leads[0]!], templateId: util.id })).summary.READY, 1);

    // after 24 h the hold lapses, but nothing resends by itself: only a new, explicit send, which is checked again
    await prisma.whatsAppMessage.updateMany({ where: { leadId: leads[0]!, errorCode: "131049" }, data: { failedAt: new Date(Date.now() - 25 * 3600_000) } });
    const c4 = f.calls.length;
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(f.calls.length, c4, "no automatic resend");
    assert.equal((await svcFor(f).preview(u, { leadIds: [leads[0]!], templateId: t.id })).summary.READY, 1, "eligible again, through the normal checks");
    assert.equal((await prisma.whatsAppTemplate.findUniqueOrThrow({ where: { id: t.id }, select: { category: true } })).category, "MARKETING", "the template category is never changed");
  });

  it("a crash right after Meta's 131049 does not send the recipient again", async () => {
    const f = fakeMeta();
    const t = await makeTemplate();
    const u = asUser("admin", Role.ADMIN);
    const lead = await makeLead({ firstName: "C0" });
    const job = await svcFor(f).createJob(u, { leadIds: [lead], templateId: t.id, idempotencyKey: uid() });
    const long = new Date(Date.now() - STALE_CLAIM_MS - 60_000);
    const failed = await prisma.whatsAppMessage.create({ data: { provider: "META", direction: "OUTBOUND", messageType: "TEMPLATE", status: "FAILED", leadId: lead, templateId: t.id, errorCode: "131049", errorMessage: "code 131049", failedAt: new Date(long.getTime() + 500), createdAt: new Date(long.getTime() + 500) } });
    await prisma.whatsAppCampaignRecipient.updateMany({ where: { campaignId: job.id, leadId: lead }, data: { status: "CLAIMED", attemptedAt: long, attempts: 1 } });
    await tickLeadBulk(prisma, { messaging: messagingFor(f), sleep: noSleep, intervalMs: 0 });
    assert.equal(f.calls.length, 0);
    const rec = await prisma.whatsAppCampaignRecipient.findFirstOrThrow({ where: { campaignId: job.id, leadId: lead }, select: { status: true, whatsAppMessageId: true, failureReason: true } });
    assert.deepEqual({ status: rec.status, id: rec.whatsAppMessageId }, { status: "FAILED", id: failed.id });
    assert.ok(rec.failureReason?.startsWith(MARKETING_LIMIT_LABEL));
  });
});
