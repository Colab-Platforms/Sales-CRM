// CUSTOMER MESSAGE: approved-template selection, dynamic fields and their order, preview, recipients and their scope, send now, scheduling, status webhooks, failures and duplicate-send prevention.
// Real service + schema on the isolated database (one rolled-back transaction per test). Meta is a fake sender: NOTHING is sent anywhere.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { WhatsAppSendError } from "../whatsapp/whatsapp.provider.js";
import type { CustomerStatusEvent } from "./report-automation.customer-message.service.js";
import { applyCustomerMessageStatus, type CustomerSendInput } from "./report-automation.customer-message.service.js";
import { ReviewedCustomerMessageService } from "./report-automation.customer-message.test-helpers.js";

class Rollback extends Error {}
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 120_000, maxWait: 30_000 });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}
after(() => prisma.$disconnect());

const SALES_BODY = "Daily sales report for {{report_date}}: we received {{total_order_count}} orders in total, {{shopify_orders}} orders from Shopify worth {{shopify_revenue}} rupees, {{other_orders}} from other platforms worth {{other_revenue}} rupees, {{telecaller_orders}} telecaller orders worth {{telecaller_revenue}} rupees, COD {{cod_revenue}} rupees, prepaid {{prepaid_revenue}} rupees and a total revenue of {{total_revenue}} rupees. Thank you.";
const SALES_VARS = ["report_date", "total_order_count", "shopify_orders", "shopify_revenue", "other_orders", "other_revenue", "telecaller_orders", "telecaller_revenue", "cod_revenue", "prepaid_revenue", "total_revenue"];
const SALES_VALUES: Record<string, string> = { report_date: "29 Nov 2026", total_order_count: "120", shopify_orders: "80", shopify_revenue: "96,000", other_orders: "10", other_revenue: "9,500", telecaller_orders: "30", telecaller_revenue: "41,000", cod_revenue: "20,000", prepaid_revenue: "126,500", total_revenue: "146,500" };

async function harness(tx: Prisma.TransactionClient) {
  const admin = await tx.user.create({ data: { name: "Admin", username: `a-${randomUUID()}`, role: Role.ADMIN } });
  const manager = await tx.user.create({ data: { name: "Manager", username: `m-${randomUUID()}`, role: Role.MANAGER } });
  const rep = await tx.user.create({ data: { name: "Rep", username: `s-${randomUUID()}`, role: Role.SALESPERSON, reportingManagerId: manager.id } });
  const group = await tx.group.create({ data: { name: `G-${randomUUID().slice(0, 6)}`, managerId: manager.id } });
  await tx.groupMember.create({ data: { groupId: group.id, userId: rep.id, joinedAt: new Date() } });
  const outsider = await tx.user.create({ data: { name: "Outsider", username: `o-${randomUUID()}`, role: Role.SALESPERSON } });
  const tag = randomUUID().slice(0, 6);
  let n = 0;
  const lead = async (ownerId: string | null, mobile: string, first = "Asha") => tx.lead.create({ data: { leadNumber: `L-${tag}-${++n}`, firstName: first, lastName: "Test", mobile, normalizedMobile: mobile.startsWith("+") ? mobile : `+91${mobile}`, ownerId }, select: { id: true } });
  const template = (o: Partial<Prisma.WhatsAppTemplateUncheckedCreateInput> = {}) =>
    tx.whatsAppTemplate.create({ data: { name: `cm_${randomUUID().slice(0, 8)}`, provider: "META", language: "en", body: SALES_BODY, variables: SALES_VARS, status: "APPROVED", components: { providerStructure: { version: 1, components: [{ type: "BODY", text: (o.body as string | undefined) ?? SALES_BODY }] } }, ...o } });
  const clock = { now: new Date("2026-11-30T05:00:00Z") };
  const sent: CustomerSendInput[] = [];
  const behaviour = { refuse: new Set<string>(), timeout: new Set<string>(), ambiguous: new Set<string>(), early: null as null | ((id: string) => Promise<void>) };
  let seq = 0;
  const svc = new ReviewedCustomerMessageService({
    db: tx,
    now: () => clock.now,
    sender: async (i) => {
      if (behaviour.refuse.has(i.to)) throw new WhatsAppSendError("Meta refused: (#131026) Message undeliverable");
      if (behaviour.timeout.has(i.to)) throw new Error("socket hang up");
      if (behaviour.ambiguous.has(i.to)) throw new WhatsAppSendError("Could not reach Meta Cloud API for template: timeout", undefined, true);
      sent.push(i);
      const id = `wamid.${++seq}.${i.to}`;
      // a Meta callback that overtakes the send response: it is handled BEFORE the CRM has saved this id
      await behaviour.early?.(id);
      return { providerMessageId: id };
    },
  });
  const actor = (u: { id: string; role: Role; username: string }) => ({ id: u.id, role: u.role, username: u.username });
  return { admin, manager, rep, outsider, lead, template, clock, sent, behaviour, svc, actor, A: actor(admin), M: actor(manager) };
}

const key = () => `k-${randomUUID()}`;

describe("customer message: templates, fields, preview", () => {
  it("offers only APPROVED Meta templates, with one field per variable in the template's own order and meaningful labels", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const good = await h.template();
      await h.template({ status: "DRAFT" });
      await h.template({ status: "PENDING" });
      await h.template({ status: "REJECTED" });
      await h.template({ status: "DISABLED" });
      await h.template({ provider: "AISENSY" });
      const offered = (await h.svc.approvedTemplates()).filter((t) => t.id === good.id || t.name.startsWith("cm_"));
      assert.deepEqual(offered.map((t) => t.id), [good.id], "draft, pending, rejected, disabled and non-Meta templates are never offered");
      assert.deepEqual(offered[0]!.fields.map((f) => f.label), ["Report Date", "Total Order Count", "Shopify Orders", "Shopify Revenue", "Other Platforms Orders", "Other Platforms Revenue", "Telecaller Orders", "Telecaller Revenue", "COD Revenue", "Prepaid Revenue", "Total Revenue"]);
      assert.deepEqual(offered[0]!.fields.map((f) => f.name), SALES_VARS);
      // any other template generates its own fields, in its own order, with readable labels
      const other = await h.template({ body: "Hello {{customer_name}}, your order {{order_number}} ships on {{ship_date}}. Thanks.", variables: ["customer_name", "order_number", "ship_date"] });
      const t2 = (await h.svc.approvedTemplates()).find((t) => t.id === other.id)!;
      assert.deepEqual(t2.fields.map((f) => [f.name, f.label]), [["customer_name", "Customer Name"], ["order_number", "Order Number"], ["ship_date", "Ship Date"]]);
    });
  });

  it("previews the finished message and refuses a draft/unapproved template or missing, empty, multi-line or unknown values", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const p = await h.svc.preview(t.id, SALES_VALUES);
      assert.equal(p.ok, true);
      assert.match(p.text, /^Daily sales report for 29 Nov 2026: we received 120 orders in total, 80 orders from Shopify worth 96,000 rupees/);
      assert.match(p.text, /total revenue of 146,500 rupees\. Thank you\.$/);
      assert.equal(p.text.includes("{{"), false);
      const missing = await h.svc.preview(t.id, { ...SALES_VALUES, shopify_revenue: "  " });
      assert.equal(missing.ok, false);
      assert.match(missing.errors[0]!, /Shopify Revenue is required/);
      assert.equal((await h.svc.preview(t.id, { ...SALES_VALUES, report_date: "29 Nov\n2026" })).ok, false, "a new line is refused (WhatsApp rejects it inside a template value)");
      assert.equal((await h.svc.preview(t.id, { ...SALES_VALUES, extra_field: "x" })).ok, false);
      const draft = await h.template({ status: "DRAFT" });
      await assert.rejects(() => h.svc.preview(draft.id, SALES_VALUES), /not approved by Meta/);
    });
  });
});

describe("customer message: recipients and permissions", () => {
  it("an Admin may message any contact, a Manager only their team's; contacts without a valid WhatsApp number are refused with their names", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const mine = await h.lead(h.rep.id, "9876500001", "Mine");
      const theirs = await h.lead(h.outsider.id, "9876500002", "Theirs");
      const noNumber = await h.lead(h.rep.id, "12", "Broken");
      const asManager = (leadIds: string[]) => h.svc.create(h.M, { templateId: t.id, values: SALES_VALUES, leadIds, idempotencyKey: key() });
      await assert.rejects(() => asManager([theirs.id]), /not available to you/);
      await assert.rejects(() => asManager([noNumber.id]), /no valid WhatsApp number: Broken Test/);
      assert.equal((await asManager([mine.id])).recipients.length, 1);
      const both = await h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [mine.id, theirs.id], idempotencyKey: key() });
      assert.equal(both.recipients.length, 2, "an Admin can select several contacts");
      assert.deepEqual(both.recipients.map((r) => r.phone).sort(), ["+919876500001", "+919876500002"]);
      // search follows the same scope
      assert.deepEqual((await h.svc.searchContacts(h.M, "Mine")).map((c) => c.id), [mine.id]);
      assert.deepEqual((await h.svc.searchContacts(h.M, "Theirs")), []);
      assert.equal((await h.svc.searchContacts(h.A, "Theirs")).length, 1);
    });
  });
});

describe("customer message: send now, status callbacks, failures", () => {
  it("sends the values in the template's order as named parameters, records Meta's message id, and only the webhook moves it to delivered / read", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const l1 = await h.lead(h.rep.id, "9876500011");
      const l2 = await h.lead(h.rep.id, "9876500012");
      const batch = await h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [l1.id, l2.id], idempotencyKey: key() });
      assert.equal(batch.status, "COMPLETED");
      assert.equal(h.sent.length, 2);
      assert.deepEqual(h.sent[0]!.paramNames, SALES_VARS, "the payload keeps the template's variable order");
      assert.deepEqual(h.sent[0]!.params, SALES_VARS.map((v) => SALES_VALUES[v]));
      assert.equal(h.sent[0]!.languageCode, "en");
      const r = batch.recipients[0]!;
      assert.equal(r.status, "SENT", "accepted by the API is SENT - never DELIVERED");
      assert.ok(r.providerMessageId?.startsWith("wamid."));
      assert.equal(r.deliveredAt, null);

      const at = (m: number) => new Date(`2026-11-30T05:0${m}:00Z`);
      const cb = (status: "SENT" | "DELIVERED" | "READ" | "FAILED", m: number, extra: { errorMessage?: string } = {}) => applyCustomerMessageStatus(tx, "META", { providerMessageId: r.providerMessageId!, status, timestamp: at(m), ...extra });
      assert.equal(await cb("DELIVERED", 1), 1);
      assert.equal(await cb("DELIVERED", 2), 0, "a duplicate callback changes nothing");
      assert.equal(await cb("READ", 3), 1);
      assert.equal(await cb("DELIVERED", 4), 0, "a late DELIVERED never moves READ backwards");
      assert.equal(await cb("FAILED", 5, { errorMessage: "late failure" }), 0, "FAILED never overrides a delivered / read message");
      const row = (await h.svc.getBatch(h.A, batch.id)).recipients.find((x) => x.id === r.id)!;
      assert.equal(row.status, "READ");
      assert.equal(row.deliveredAt!.toISOString(), at(1).toISOString());
      assert.equal(row.readAt!.toISOString(), at(3).toISOString());
      // an id that belongs to no customer message changes nothing, and a non-Meta provider is ignored
      assert.equal(await applyCustomerMessageStatus(tx, "META", { providerMessageId: "wamid.unknown", status: "DELIVERED", timestamp: at(1) }), 0);
      assert.equal(await applyCustomerMessageStatus(tx, "AISENSY", { providerMessageId: r.providerMessageId!, status: "DELIVERED", timestamp: at(1) }), 0);
      // the other recipient is untouched
      assert.equal((await h.svc.getBatch(h.A, batch.id)).recipients.find((x) => x.id === batch.recipients[1]!.id)!.status, "SENT");
    });
  });

  it("a Meta refusal is FAILED with Meta's reason, a timeout is UNCERTAIN and never re-sent, and a callback can later mark an accepted message FAILED", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const ok = await h.lead(h.rep.id, "9876500021");
      const bad = await h.lead(h.rep.id, "9876500022");
      const slow = await h.lead(h.rep.id, "9876500023");
      h.behaviour.refuse.add("+919876500022");
      h.behaviour.timeout.add("+919876500023");
      const batch = await h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [ok.id, bad.id, slow.id], idempotencyKey: key() });
      const by = (p: string) => batch.recipients.find((r) => r.phone.endsWith(p))!;
      assert.equal(by("021").status, "SENT");
      assert.equal(by("022").status, "FAILED");
      assert.match(by("022").error!, /Meta refused/);
      assert.ok(by("022").failedAt);
      assert.equal(by("023").status, "UNCERTAIN");
      assert.match(by("023").error!, /may have been delivered/);
      assert.equal(batch.status, "COMPLETED");
      // running the batch again never re-sends the failed or uncertain recipients
      const before = h.sent.length;
      await h.svc.process(batch.id);
      assert.equal(h.sent.length, before);
      // Meta later reports the accepted message as undeliverable
      await applyCustomerMessageStatus(tx, "META", { providerMessageId: by("021").providerMessageId!, status: "FAILED", timestamp: new Date(), errorMessage: "Message undeliverable (131026)" });
      const row = (await h.svc.getBatch(h.A, batch.id)).recipients.find((r) => r.phone.endsWith("021"))!;
      assert.equal(row.status, "FAILED");
      assert.equal(row.error, "Message undeliverable (131026)");
    });
  });

  it("collapses a double submit (same key), refuses a second send of one phone in a batch, and two simultaneous workers send each recipient once", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const l1 = await h.lead(h.rep.id, "9876500031");
      const input = { templateId: t.id, values: SALES_VALUES, leadIds: [l1.id], idempotencyKey: key() };
      const first = await h.svc.create(h.A, input);
      const again = await h.svc.create(h.A, input);
      assert.equal(again.id, first.id);
      assert.equal(again.reused, true);
      assert.equal(h.sent.length, 1, "the retry sent nothing");
      await assert.rejects(() => h.svc.create(h.M, input), /already used/, "another user cannot read a batch through its key");
      // two leads with the same phone collapse to one message
      const a = await h.lead(h.rep.id, "9876500032");
      const b = await h.lead(h.rep.id, "9876500032", "Twin");
      const dup = await h.svc.create(h.A, { ...input, leadIds: [a.id, b.id], idempotencyKey: key() });
      assert.equal(dup.recipients.length, 1);
      // a queued batch processed by two workers at once
      const queued = await h.svc.create(h.A, { ...input, leadIds: [l1.id], idempotencyKey: key(), sendAt: "2026-11-30T06:00:00Z" });
      h.clock.now = new Date("2026-11-30T06:00:01Z");
      const sentBefore = h.sent.length;
      await Promise.all([h.svc.runDue(), h.svc.runDue()]);
      assert.equal(h.sent.length - sentBefore, 1, "one send, however many ticks");
      assert.equal((await h.svc.getBatch(h.A, queued.id)).status, "COMPLETED");
    });
  });
});

describe("customer message: scheduling", () => {
  it("schedules for a chosen date and time, sends nothing early, sends once when due, and lists every state", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const l1 = await h.lead(h.rep.id, "9876500041");
      const base = { templateId: t.id, values: SALES_VALUES, leadIds: [l1.id] };
      await assert.rejects(() => h.svc.create(h.A, { ...base, idempotencyKey: key(), sendAt: "2026-11-30T05:00:30Z" }), /at least a minute/);
      await assert.rejects(() => h.svc.create(h.A, { ...base, idempotencyKey: key(), sendAt: "not a date" }), /valid date/);
      await assert.rejects(() => h.svc.create(h.A, { ...base, idempotencyKey: key(), sendAt: "2027-06-01T05:00:00Z" }), /60 days/);
      const batch = await h.svc.create(h.A, { ...base, idempotencyKey: key(), sendAt: "2026-11-30T09:30:00Z" });
      assert.equal(batch.status, "SCHEDULED");
      assert.equal(batch.recipients[0]!.status, "SCHEDULED");
      assert.equal(h.sent.length, 0);
      h.clock.now = new Date("2026-11-30T09:29:00Z");
      assert.deepEqual(await h.svc.runDue(), { started: 0 });
      assert.equal(h.sent.length, 0, "not sent before its time");
      h.clock.now = new Date("2026-11-30T09:30:05Z");
      assert.deepEqual(await h.svc.runDue(), { started: 1 });
      assert.equal(h.sent.length, 1);
      assert.deepEqual(await h.svc.runDue(), { started: 0 }, "a later tick does not send it again");
      const done = (await h.svc.list(h.A)).find((b) => b.id === batch.id)!;
      assert.equal(done.status, "COMPLETED");
      assert.equal(done.counts.SENT, 1);
      assert.equal(done.scheduledFor!.toISOString(), "2026-11-30T09:30:00.000Z");
    });
  });

  it("cancels a scheduled message before it starts (never after); a template disabled in the meantime fails the send without calling Meta", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const l1 = await h.lead(h.rep.id, "9876500051");
      const base = { templateId: t.id, values: SALES_VALUES, leadIds: [l1.id] };
      const cancelled = await h.svc.create(h.A, { ...base, idempotencyKey: key(), sendAt: "2026-11-30T08:00:00Z" });
      await assert.rejects(() => h.svc.cancel(h.M, cancelled.id), /not found/, "a Manager cannot cancel an Admin's message");
      const c = await h.svc.cancel(h.A, cancelled.id);
      assert.equal(c.status, "CANCELLED");
      assert.equal(c.recipients[0]!.status, "CANCELLED");
      await assert.rejects(() => h.svc.cancel(h.A, cancelled.id), /already cancelled/);
      h.clock.now = new Date("2026-11-30T08:01:00Z");
      assert.deepEqual(await h.svc.runDue(), { started: 0 });
      assert.equal(h.sent.length, 0);

      const l2 = await h.lead(h.rep.id, "9876500052");
      const late = await h.svc.create(h.A, { ...base, leadIds: [l2.id], idempotencyKey: key(), sendAt: "2026-11-30T10:00:00Z" });
      await tx.whatsAppTemplate.update({ where: { id: t.id }, data: { status: "DISABLED" } });
      h.clock.now = new Date("2026-11-30T10:00:10Z");
      await h.svc.runDue();
      const after = await h.svc.getBatch(h.A, late.id);
      assert.equal(h.sent.length, 0);
      assert.equal(after.recipients[0]!.status, "FAILED");
      assert.match(after.recipients[0]!.error!, /no longer approved/);
      await assert.rejects(() => h.svc.cancel(h.A, late.id), /already started/);
    });
  });

  it("a server that stopped mid-send leaves the recipient UNCERTAIN (never re-sent), and a Manager sees only their own messages", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const l1 = await h.lead(h.rep.id, "9876500061");
      const batch = await h.svc.create(h.M, { templateId: t.id, values: SALES_VALUES, leadIds: [l1.id], idempotencyKey: key(), sendAt: "2026-11-30T07:00:00Z" });
      // simulate a worker that claimed the recipient and died
      await tx.customerMessageBatch.update({ where: { id: batch.id }, data: { status: "PROCESSING" } });
      await tx.$executeRaw`UPDATE customer_message_recipients SET status = 'SENDING', updated_at = ${new Date("2026-11-30T05:00:00Z")} WHERE batch_id = ${batch.id}::uuid`;
      h.clock.now = new Date("2026-11-30T05:10:00Z");
      await h.svc.runDue();
      const row = (await h.svc.getBatch(h.M, batch.id)).recipients[0]!;
      assert.equal(row.status, "UNCERTAIN");
      assert.equal(h.sent.length, 0);
      assert.equal((await h.svc.getBatch(h.M, batch.id)).status, "COMPLETED");
      assert.equal((await h.svc.list(h.M)).length, 1);
      const other = await tx.user.create({ data: { name: "M2", username: `m2-${randomUUID()}`, role: Role.MANAGER } });
      assert.equal((await h.svc.list({ id: other.id, role: Role.MANAGER, username: other.username })).length, 0);
      await assert.rejects(() => h.svc.getBatch({ id: other.id, role: Role.MANAGER, username: other.username }, batch.id), /not found/);
      assert.ok((await h.svc.list(h.A)).some((b) => b.id === batch.id), "an Admin sees every message");
    });
  });
});

const T = (m: number, s2 = 0) => new Date(`2026-11-30T05:${String(m).padStart(2, "0")}:${String(s2).padStart(2, "0")}Z`);

describe("customer message: the early-webhook race (Meta reports before the send response is saved)", () => {
  async function oneRecipient(h: Awaited<ReturnType<typeof harness>>, phone = "9876500071") {
    const t = await h.template();
    const l = await h.lead(h.rep.id, phone);
    return { t, l, input: { templateId: t.id, values: SALES_VALUES, leadIds: [l.id], idempotencyKey: key() } };
  }
  const ev = (tx: Prisma.TransactionClient, id: string, status: CustomerStatusEvent["status"], at: Date, errorMessage?: string) => applyCustomerMessageStatus(tx, "META", { providerMessageId: id, status, timestamp: at, ...(errorMessage ? { errorMessage } : {}) });
  const events = (tx: Prisma.TransactionClient) => tx.customerMessageStatusEvent.count();

  it("1. DELIVERED before the send response is saved is kept, then applied", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const { input } = await oneRecipient(h);
      h.behaviour.early = async (id) => { assert.equal(await ev(tx, id, "DELIVERED", T(1)), 0, "no row carries the id yet"); assert.equal(await events(tx), 1, "kept durably"); };
      const b = await h.svc.create(h.A, input);
      const r = b.recipients[0]!;
      assert.equal(r.status, "DELIVERED");
      assert.equal(r.deliveredAt!.toISOString(), T(1).toISOString());
      assert.ok(r.sentAt && r.providerMessageId);
      assert.equal(await events(tx), 0, "the kept event was consumed");
    });
  });

  it("2. READ before the send response is saved is kept, then applied (and implies delivered)", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const { input } = await oneRecipient(h);
      h.behaviour.early = async (id) => { await ev(tx, id, "READ", T(3)); };
      const r = (await h.svc.create(h.A, input)).recipients[0]!;
      assert.equal(r.status, "READ");
      assert.equal(r.readAt!.toISOString(), T(3).toISOString());
      assert.ok(r.deliveredAt, "a read message was necessarily delivered");
      assert.equal(await events(tx), 0);
    });
  });

  it("3. FAILED before the send response is saved is kept, then applied with the reason from Meta", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const { input } = await oneRecipient(h);
      h.behaviour.early = async (id) => { await ev(tx, id, "FAILED", T(2), "Message undeliverable (131026)"); };
      const r = (await h.svc.create(h.A, input)).recipients[0]!;
      assert.equal(r.status, "FAILED");
      assert.equal(r.error, "Message undeliverable (131026)");
      assert.ok(r.failedAt);
      assert.equal(await events(tx), 0);
    });
  });

  it("4. duplicate callbacks - before and after the response - change nothing twice", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const { input } = await oneRecipient(h);
      h.behaviour.early = async (id) => { await ev(tx, id, "DELIVERED", T(1)); await ev(tx, id, "DELIVERED", T(1)); await ev(tx, id, "DELIVERED", T(2)); assert.equal(await events(tx), 1, "one row per (id, status)"); };
      const b = await h.svc.create(h.A, input);
      const r = b.recipients[0]!;
      assert.equal(r.status, "DELIVERED");
      assert.equal(r.deliveredAt!.toISOString(), T(1).toISOString(), "the first one wins");
      assert.equal(await ev(tx, r.providerMessageId!, "DELIVERED", T(4)), 0);
      assert.equal(await ev(tx, r.providerMessageId!, "DELIVERED", T(4)), 0);
      const after = (await h.svc.getBatch(h.A, b.id)).recipients[0]!;
      assert.equal(after.deliveredAt!.toISOString(), T(1).toISOString());
    });
  });

  it("5. READ then DELIVERED (out of order) end as READ with both times; DELIVERED after READ never downgrades", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const { input } = await oneRecipient(h);
      h.behaviour.early = async (id) => { await ev(tx, id, "READ", T(3)); await ev(tx, id, "DELIVERED", T(2)); };
      const r = (await h.svc.create(h.A, input)).recipients[0]!;
      assert.equal(r.status, "READ");
      assert.equal(r.deliveredAt!.toISOString(), T(2).toISOString(), "replayed oldest first");
      assert.equal(r.readAt!.toISOString(), T(3).toISOString());
      assert.equal(await ev(tx, r.providerMessageId!, "DELIVERED", T(9)), 0);
      assert.equal((await tx.customerMessageRecipient.findUniqueOrThrow({ where: { id: r.id } })).status, "READ");
    });
  });

  it("6. a callback that matches nothing is ignored when no send is in flight, and an unmatched kept one is purged after an hour", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      assert.equal(await ev(tx, "wamid.someone.else", "DELIVERED", T(1)), 0);
      assert.equal(await events(tx), 0, "nothing in flight: not stored (it belongs to a report or an inbox message)");
      const { input } = await oneRecipient(h);
      h.behaviour.early = async () => { await ev(tx, "wamid.unrelated", "READ", T(1)); };
      const r = (await h.svc.create(h.A, input)).recipients[0]!;
      assert.equal(r.status, "SENT", "an unrelated id never touches this message");
      assert.equal(await events(tx), 1, "kept only while it could still belong to an in-flight send");
      await tx.$executeRaw`UPDATE customer_message_status_events SET created_at = ${new Date("2026-11-30T05:00:00Z")}`;
      h.clock.now = new Date("2026-11-30T05:30:00Z");
      await h.svc.runDue();
      assert.equal(await events(tx), 1, "not yet old enough");
      h.clock.now = new Date("2026-11-30T07:00:00Z");
      await h.svc.runDue();
      assert.equal(await events(tx), 0, "purged");
    });
  });

  it("7. the normal order - response saved, then callbacks - still works, and a late FAILED never overrides a delivered message", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const { input } = await oneRecipient(h);
      const r = (await h.svc.create(h.A, input)).recipients[0]!;
      assert.equal(r.status, "SENT");
      await ev(tx, r.providerMessageId!, "DELIVERED", T(1));
      await ev(tx, r.providerMessageId!, "READ", T(2));
      assert.equal((await tx.customerMessageRecipient.findUniqueOrThrow({ where: { id: r.id } })).status, "READ");
      assert.equal(await ev(tx, r.providerMessageId!, "FAILED", T(3), "late"), 0);
    });
  });
});

describe("customer message: the early-callback buffer stays bounded", () => {
  it("adding an event purges events older than the retention window without a scheduler tick, and keeps fresh ones for replay", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const l = await h.lead(h.rep.id, "9876500099");
      await tx.customerMessageStatusEvent.create({ data: { providerMessageId: "wamid.stale", status: "DELIVERED", occurredAt: new Date(), createdAt: new Date(Date.now() - 2 * 3_600_000) } });
      await tx.customerMessageStatusEvent.create({ data: { providerMessageId: "wamid.fresh", status: "DELIVERED", occurredAt: new Date(), createdAt: new Date(Date.now() - 10 * 60_000) } });
      h.behaviour.early = async () => { await applyCustomerMessageStatus(tx, "META", { providerMessageId: "wamid.new", status: "READ", timestamp: new Date() }); };
      await h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [l.id], idempotencyKey: key() });
      const left = (await tx.customerMessageStatusEvent.findMany({ select: { providerMessageId: true } })).map((e) => e.providerMessageId).sort();
      assert.deepEqual(left, ["wamid.fresh", "wamid.new"], "the 2-hour-old event is gone; the 10-minute-old one is still there for replay");
    });
  });
});

describe("customer message: an unknown outcome is never retried and never called a failure", () => {
  it("a timeout, a dropped connection and a 5xx are UNCERTAIN (not FAILED); a 4xx refusal is FAILED; nothing retries by itself", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const a = await h.lead(h.rep.id, "9876500081");
      const b = await h.lead(h.rep.id, "9876500082");
      const c = await h.lead(h.rep.id, "9876500083");
      h.behaviour.timeout.add("+919876500081");
      h.behaviour.ambiguous.add("+919876500082");
      h.behaviour.refuse.add("+919876500083");
      const batch = await h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [a.id, b.id, c.id], idempotencyKey: key() });
      const st = (p: string) => batch.recipients.find((r) => r.phone.endsWith(p))!.status;
      assert.deepEqual([st("081"), st("082"), st("083")], ["UNCERTAIN", "UNCERTAIN", "FAILED"]);
      // the failures are cleared, so a retry WOULD succeed - proving nothing retries it
      h.behaviour.timeout.clear(); h.behaviour.ambiguous.clear(); h.behaviour.refuse.clear();
      h.clock.now = new Date("2026-11-30T06:00:00Z");
      for (let i = 0; i < 3; i++) { await h.svc.runDue(); await h.svc.process(batch.id); }
      assert.equal(h.sent.length, 0, "no retry, however many ticks");
      const after = (await h.svc.getBatch(h.A, batch.id)).recipients;
      assert.deepEqual(after.map((r) => r.status).sort(), ["FAILED", "UNCERTAIN", "UNCERTAIN"]);
      assert.ok(after.filter((r) => r.status === "UNCERTAIN").every((r) => /may have been delivered/.test(r.error ?? "") && r.updatedAt), "the reason and the time are available to investigate");
      const key0 = (await tx.customerMessageBatch.findUniqueOrThrow({ where: { id: batch.id } })).idempotencyKey;
      assert.equal((await h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [c.id, a.id, b.id], idempotencyKey: key0 })).reused, true, "the same request never resends, whatever the recipient order");
      await assert.rejects(() => h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [a.id], idempotencyKey: key0 }), (e: any) => e.statusCode === 409 && e.data?.code === "REQUEST_CHANGED" && /was NOT sent/.test(e.message), "a CHANGED request is never reported as already sent");
      assert.equal(h.sent.length, 0);
    });
  });
});

describe("customer message: scheduler restart and missed messages", () => {
  it("picks up a batch a dead process left half-started, sending only recipients that were never claimed", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const a = await h.lead(h.rep.id, "9876500091");
      const b = await h.lead(h.rep.id, "9876500092");
      const batch = await h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [a.id, b.id], idempotencyKey: key(), sendAt: "2026-11-30T06:00:00Z" });
      // the process claimed the batch and the first recipient, then died: the second recipient is still SCHEDULED, the first is SENDING
      await tx.customerMessageBatch.update({ where: { id: batch.id }, data: { status: "PROCESSING", startedAt: new Date("2026-11-30T06:00:00Z") } });
      const [first, second] = batch.recipients;
      await tx.customerMessageRecipient.update({ where: { id: first!.id }, data: { status: "SENDING" } });
      await tx.$executeRaw`UPDATE customer_message_recipients SET updated_at = ${new Date("2026-11-30T06:00:00Z")} WHERE batch_id = ${batch.id}::uuid`;
      h.clock.now = new Date("2026-11-30T06:20:00Z");
      await h.svc.runDue();
      const rows = (await h.svc.getBatch(h.A, batch.id)).recipients;
      assert.equal(rows.find((r) => r.id === first!.id)!.status, "UNCERTAIN", "the claimed one is never sent again");
      assert.equal(rows.find((r) => r.id === second!.id)!.status, "SENT", "the never-claimed one is sent");
      assert.equal(h.sent.length, 1);
      assert.equal((await h.svc.getBatch(h.A, batch.id)).status, "COMPLETED");
    });
  });

  it("sends a slightly late batch (restart within the grace period) but never one that is hours late", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const a = await h.lead(h.rep.id, "9876500093");
      const b = await h.lead(h.rep.id, "9876500094");
      const c = await h.lead(h.rep.id, "9876500095");
      const base = { templateId: t.id, values: SALES_VALUES };
      const soon = await h.svc.create(h.A, { ...base, leadIds: [a.id], idempotencyKey: key(), sendAt: "2026-11-30T06:00:00Z" });
      const old = await h.svc.create(h.A, { ...base, leadIds: [b.id], idempotencyKey: key(), sendAt: "2026-11-30T05:30:00Z" });
      const missed = await h.svc.create(h.A, { ...base, leadIds: [c.id], idempotencyKey: key(), sendAt: "2026-11-30T05:10:00Z" });
      h.clock.now = new Date("2026-11-30T08:20:00Z"); // down for 2h20m / 2h50m / 3h10m
      await h.svc.runDue();
      assert.equal((await h.svc.getBatch(h.A, soon.id)).recipients[0]!.status, "SENT", "2h20m late is still sent");
      assert.equal((await h.svc.getBatch(h.A, old.id)).recipients[0]!.status, "SENT", "2h50m late is still sent");
      const m = await h.svc.getBatch(h.A, missed.id);
      assert.equal(m.recipients[0]!.status, "FAILED", "3h10m late is not sent");
      assert.match(m.recipients[0]!.error!, /Missed.*NOT sent/);
      assert.equal(m.status, "COMPLETED");
      assert.equal(h.sent.length, 2);
    });
  });

  it("a cancelled message is never sent, even after a restart; the chosen India time is the exact instant", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const a = await h.lead(h.rep.id, "9876500096");
      // 09:30 IST on 1 Dec = 04:00 UTC
      const batch = await h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [a.id], idempotencyKey: key(), sendAt: new Date("2026-12-01T09:30:00+05:30").toISOString() });
      assert.equal(batch.scheduledFor!.toISOString(), "2026-12-01T04:00:00.000Z");
      h.clock.now = new Date("2026-12-01T03:59:59Z");
      assert.deepEqual(await h.svc.runDue(), { started: 0 }, "not one second early");
      await h.svc.cancel(h.A, batch.id);
      h.clock.now = new Date("2026-12-01T04:00:30Z");
      await h.svc.runDue();
      await h.svc.process(batch.id);
      assert.equal(h.sent.length, 0);
      assert.equal((await h.svc.getBatch(h.A, batch.id)).recipients[0]!.status, "CANCELLED");
    });
  });
});

/** The same database, with one method of one model replaced - to force an exact interleaving or a failure at a precise point. */
function intercept(tx: Prisma.TransactionClient, model: "customerMessageRecipient" | "customerMessageStatusEvent", method: string, wrap: (real: (a?: unknown) => Promise<unknown>) => (a?: unknown) => Promise<unknown>): Prisma.TransactionClient {
  return new Proxy(tx, {
    get(target, prop) {
      const value = (target as never)[prop as never] as never;
      if (prop !== model) return value;
      return new Proxy(value as object, { get: (m, p) => (p === method ? wrap(((a?: unknown) => ((m as never)[p as never] as (x?: unknown) => Promise<unknown>)(a))) : (m as never)[p as never]) });
    },
  });
}

describe("customer message: audit - forced interleavings", () => {
  async function sentRow(tx: Prisma.TransactionClient, h: Awaited<ReturnType<typeof harness>>, status: "SENDING" | "SENT", providerMessageId: string | null) {
    const t = await h.template();
    const batch = await tx.customerMessageBatch.create({ data: { idempotencyKey: key(), templateId: t.id, templateName: t.name, templateLanguage: "en", templateBody: SALES_BODY, values: SALES_VARS.map((name) => ({ name, value: "v" })), previewText: "x", status: "PROCESSING", createdById: h.admin.id, recipients: { create: [{ phone: "+919876500200", status, providerMessageId }] } }, include: { recipients: true } });
    return batch.recipients[0]!;
  }

  it("A. the send response is saved (and replays nothing) BETWEEN the callback's lookup and its in-flight check: the callback is still applied", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const row = await sentRow(tx, h, "SENDING", null);
      const db = intercept(tx, "customerMessageRecipient", "findFirst", (real) => async (a) => {
        // markSent completes right here: id saved, status SENT, and its replay found nothing buffered
        await tx.customerMessageRecipient.update({ where: { id: row.id }, data: { status: "SENT", providerMessageId: "wamid.gap" } });
        return real(a);
      });
      await applyCustomerMessageStatus(db, "META", { providerMessageId: "wamid.gap", status: "DELIVERED", timestamp: T(1) });
      assert.equal((await tx.customerMessageRecipient.findUniqueOrThrow({ where: { id: row.id } })).status, "DELIVERED");
    });
  });

  it("B. a database error while replaying, AFTER the message id is saved, never turns a sent message into UNCERTAIN", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const l = await h.lead(h.rep.id, "9876500201");
      let failed = false;
      const db = intercept(tx, "customerMessageStatusEvent", "findMany", (real) => async (a) => { if (!failed) { failed = true; throw new Error("database connection lost"); } return real(a); });
      const svc = new ReviewedCustomerMessageService({ db, now: () => h.clock.now, sender: async () => ({ providerMessageId: "wamid.dberr" }) });
      const batch = await svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [l.id], idempotencyKey: key() });
      assert.equal(failed, true);
      assert.equal(batch.recipients[0]!.status, "SENT");
      assert.equal(batch.recipients[0]!.providerMessageId, "wamid.dberr");
    });
  });

  it("C. a callback left buffered (the process stopped between saving the id and replaying) is replayed by the next tick, even when old, before any purge", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const row = await sentRow(tx, h, "SENT", "wamid.orphan");
      await tx.customerMessageStatusEvent.create({ data: { providerMessageId: "wamid.orphan", status: "DELIVERED", occurredAt: T(1), createdAt: new Date("2026-11-30T01:00:00Z") } });
      await h.svc.runDue();
      assert.equal((await tx.customerMessageRecipient.findUniqueOrThrow({ where: { id: row.id } })).status, "DELIVERED");
      assert.equal(await tx.customerMessageStatusEvent.count(), 0);
    });
  });

  it("D. a half-started batch resumed hours late is NOT sent (the same 3-hour limit as a batch that never started)", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const t = await h.template();
      const a = await h.lead(h.rep.id, "9876500202");
      const batch = await h.svc.create(h.A, { templateId: t.id, values: SALES_VALUES, leadIds: [a.id], idempotencyKey: key(), sendAt: "2026-11-30T06:00:00Z" });
      await tx.customerMessageBatch.update({ where: { id: batch.id }, data: { status: "PROCESSING", startedAt: new Date("2026-11-30T06:00:00Z") } });
      await tx.$executeRaw`UPDATE customer_message_recipients SET status = 'QUEUED', updated_at = ${new Date("2026-11-30T06:00:00Z")} WHERE batch_id = ${batch.id}::uuid`;
      h.clock.now = new Date("2026-11-30T16:00:00Z");
      await h.svc.runDue();
      const row = (await h.svc.getBatch(h.A, batch.id)).recipients[0]!;
      assert.equal(h.sent.length, 0, "10 hours late: nothing sent");
      assert.equal(row.status, "FAILED");
      assert.match(row.error!, /Missed.*NOT sent/);
      assert.equal((await h.svc.getBatch(h.A, batch.id)).status, "COMPLETED");
    });
  });
});
