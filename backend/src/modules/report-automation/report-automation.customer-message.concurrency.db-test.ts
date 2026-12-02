// CUSTOMER MESSAGE under REAL concurrency: committed rows and truly parallel database connections (no rolled-back transaction, which would serialise everything and prove nothing about workers).
// Several service instances stand in for several application servers. Meta is a fake sender that waits a little, so the claims overlap. Runs only on the isolated database; the rows it creates are removed at the end.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import { applyCustomerMessageStatus, type CustomerSendInput } from "./report-automation.customer-message.service.js";
import { ReviewedCustomerMessageService } from "./report-automation.customer-message.test-helpers.js";
import { snapshotOf } from "./report-automation.customer-message.review.js";

const tag = randomUUID().slice(0, 8);
const VARS = ["order_number", "ship_date"];
const VALUES = { order_number: "A-1", ship_date: "2 Dec 2026" };
const BODY = "Hello, your order {{order_number}} ships on {{ship_date}}. Thank you for shopping with us.";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ids = { users: [] as string[], leads: [] as string[], group: "", template: "" };
let admin: { id: string; role: Role; username: string };

/** One fake "server": its own service object over the shared database, counting every send it makes. */
function server(log: Map<string, number>, delayMs = 15, early?: (id: string, to: string) => void, sendNowWaitMs?: number) {
  let seq = 0;
  return new ReviewedCustomerMessageService({
    ...(sendNowWaitMs !== undefined ? { sendNowWaitMs } : {}),
    sender: async (i: CustomerSendInput) => {
      log.set(i.to, (log.get(i.to) ?? 0) + 1);
      await sleep(delayMs);
      const id = `wamid.${tag}.${i.to}.${++seq}.${randomUUID().slice(0, 4)}`;
      early?.(id, i.to);
      return { providerMessageId: id };
    },
  });
}
const phones = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `+9198765${String(10_000 + from + i).slice(-5)}`);

before(async () => {
  const u = (name: string, role: Role, extra: object = {}) => prisma.user.create({ data: { name, username: `cc-${tag}-${name}`, role, ...extra } });
  const a = await u("admin", Role.ADMIN);
  const m = await u("mgr", Role.MANAGER);
  const rep = await u("rep", Role.SALESPERSON, { reportingManagerId: m.id });
  ids.users = [a.id, m.id, rep.id];
  admin = { id: a.id, role: Role.ADMIN, username: a.username };
  const g = await prisma.group.create({ data: { name: `cc-${tag}`, managerId: m.id } });
  ids.group = g.id;
  await prisma.groupMember.create({ data: { groupId: g.id, userId: rep.id, joinedAt: new Date() } });
  const t = await prisma.whatsAppTemplate.create({ data: { name: `cc_${tag}`, provider: "META", language: "en", body: BODY, variables: VARS, status: "APPROVED", components: { providerStructure: { version: 1, components: [{ type: "BODY", text: BODY }] } } } });
  ids.template = t.id;
  let n = 0;
  for (const phone of phones(40)) {
    const l = await prisma.lead.create({ data: { leadNumber: `CC-${tag}-${++n}`, firstName: `Cc${n}`, mobile: phone.slice(3), normalizedMobile: phone, ownerId: rep.id }, select: { id: true } });
    ids.leads.push(l.id);
  }
});

after(async () => {
  try {
    await prisma.customerMessageBatch.deleteMany({ where: { createdById: { in: ids.users } } });
    await prisma.customerMessageStatusEvent.deleteMany({ where: { providerMessageId: { startsWith: `wamid.${tag}` } } });
    await prisma.lead.deleteMany({ where: { id: { in: ids.leads } } });
    await prisma.groupMember.deleteMany({ where: { groupId: ids.group } });
    await prisma.group.deleteMany({ where: { id: ids.group } });
    await prisma.whatsAppTemplate.deleteMany({ where: { id: ids.template } });
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
  } finally {
    await prisma.$disconnect();
  }
});

const leadsFor = (from: number, count: number) => ids.leads.slice(from, from + count);

describe("customer message: real concurrency (committed rows, parallel connections)", () => {
  it("eight simultaneous submits of the same request key create ONE batch and send each recipient once", async () => {
    const log = new Map<string, number>();
    const servers = Array.from({ length: 4 }, () => server(log));
    const input = { templateId: ids.template, values: VALUES, leadIds: leadsFor(0, 3), idempotencyKey: `cc-${tag}-same-key` };
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => servers[i % 4]!.create(admin, input)));
    assert.equal(new Set(results.map((r) => r.id)).size, 1, "every caller got the same batch");
    assert.equal(await prisma.customerMessageBatch.count({ where: { idempotencyKey: input.idempotencyKey } }), 1);
    assert.equal(await prisma.customerMessageRecipient.count({ where: { batchId: results[0]!.id } }), 3);
    assert.equal(log.size, 3);
    assert.deepEqual([...log.values()], [1, 1, 1], "each number was sent exactly once");
  });

  it("three simultaneous workers on one queued batch send every recipient exactly once", async () => {
    const log = new Map<string, number>();
    const batch = await prisma.customerMessageBatch.create({
      data: {
        idempotencyKey: `cc-${tag}-queued`, templateSnapshot: snapshotOf(await prisma.whatsAppTemplate.findUniqueOrThrow({ where: { id: ids.template } })) as never, templateId: ids.template, templateName: `cc_${tag}`, templateLanguage: "en", templateBody: BODY, values: VARS.map((name) => ({ name, value: VALUES[name as keyof typeof VALUES] })), previewText: "x", status: "PROCESSING", startedAt: new Date(), createdById: admin.id,
        recipients: { create: phones(12, 100).map((phone) => ({ phone, name: phone, status: "QUEUED" as const, queuedAt: new Date() })) },
      },
    });
    await Promise.all([server(log).process(batch.id), server(log).process(batch.id), server(log).process(batch.id)]);
    assert.equal(log.size, 12);
    assert.ok([...log.values()].every((c) => c === 1), `a recipient was sent more than once: ${JSON.stringify([...log].filter(([, c]) => c !== 1))}`);
    const rows = await prisma.customerMessageRecipient.findMany({ where: { batchId: batch.id } });
    assert.ok(rows.every((r) => r.status === "SENT" && r.providerMessageId && r.attempts === 1), "every row SENT after exactly one attempt");
    assert.equal((await prisma.customerMessageBatch.findUniqueOrThrow({ where: { id: batch.id } })).status, "COMPLETED");
  });

  it("four scheduler ticks (four servers) starting the same due batch at once send each recipient exactly once", async () => {
    const log = new Map<string, number>();
    const created = await server(log).create(admin, { templateId: ids.template, values: VALUES, leadIds: leadsFor(10, 6), idempotencyKey: `cc-${tag}-sched`, sendAt: new Date(Date.now() + 90_000).toISOString() });
    assert.equal(created.status, "SCHEDULED");
    await prisma.customerMessageBatch.update({ where: { id: created.id }, data: { scheduledFor: new Date(Date.now() - 1000) } }); // it is now due
    const before = log.size;
    const started = await Promise.all([server(log).runDue(), server(log).runDue(), server(log).runDue(), server(log).runDue()]);
    assert.equal(started.reduce((n, s) => n + s.started, 0), 1, "exactly one server won the claim");
    assert.equal(log.size - before, 6);
    assert.ok([...log].filter(([p]) => created.recipients.some((r) => r.phone === p)).every(([, c]) => c === 1));
    assert.equal((await prisma.customerMessageBatch.findUniqueOrThrow({ where: { id: created.id } })).status, "COMPLETED");
  });

  it("a cancel racing the scheduler: exactly one wins, and a cancelled batch sends nothing", async () => {
    for (let round = 0; round < 6; round++) {
      const log = new Map<string, number>();
      const svc = server(log, 5);
      const b = await svc.create(admin, { templateId: ids.template, values: VALUES, leadIds: leadsFor(20 + round, 1), idempotencyKey: `cc-${tag}-race-${round}`, sendAt: new Date(Date.now() + 90_000).toISOString() });
      await prisma.customerMessageBatch.update({ where: { id: b.id }, data: { scheduledFor: new Date(Date.now() - 1000) } });
      const [cancel, tick] = await Promise.allSettled([svc.cancel(admin, b.id), server(log, 5).runDue()]);
      const final = await prisma.customerMessageBatch.findUniqueOrThrow({ where: { id: b.id }, include: { recipients: true } });
      if (final.status === "CANCELLED") {
        assert.equal(cancel.status, "fulfilled");
        assert.equal(log.size, 0, "cancelled: nothing sent");
        assert.ok(final.recipients.every((r) => r.status === "CANCELLED"));
      } else {
        assert.equal(cancel.status, "rejected", "the tick won, so the cancel must have been refused");
        assert.equal(tick.status, "fulfilled");
        assert.equal(log.size, 1);
      }
    }
  });

  it("concurrent DELIVERED / READ callbacks for one message never leave it below READ, in any interleaving", async () => {
    const batch = await prisma.customerMessageBatch.create({
      data: { idempotencyKey: `cc-${tag}-cb`, templateId: ids.template, templateName: `cc_${tag}`, templateLanguage: "en", templateBody: BODY, values: [], previewText: "x", status: "COMPLETED", createdById: admin.id,
        recipients: { create: phones(25, 300).map((phone, i) => ({ phone, status: "SENT" as const, sentAt: new Date(), providerMessageId: `wamid.${tag}.cb.${i}` })) } },
      include: { recipients: true },
    });
    const at = (s: number) => new Date(Date.UTC(2026, 10, 30, 5, 0, s));
    await Promise.all(batch.recipients.flatMap((r) => {
      const calls = [
        () => applyCustomerMessageStatus(prisma, "META", { providerMessageId: r.providerMessageId!, status: "DELIVERED", timestamp: at(1) }),
        () => applyCustomerMessageStatus(prisma, "META", { providerMessageId: r.providerMessageId!, status: "READ", timestamp: at(5) }),
        () => applyCustomerMessageStatus(prisma, "META", { providerMessageId: r.providerMessageId!, status: "DELIVERED", timestamp: at(1) }),
        () => applyCustomerMessageStatus(prisma, "META", { providerMessageId: r.providerMessageId!, status: "READ", timestamp: at(5) }),
      ];
      return calls.sort(() => Math.random() - 0.5).map((c) => c());
    }));
    const rows = await prisma.customerMessageRecipient.findMany({ where: { batchId: batch.id } });
    assert.ok(rows.every((r) => r.status === "READ" && r.readAt && r.deliveredAt), `a message ended below READ: ${JSON.stringify(rows.filter((r) => r.status !== "READ").map((r) => r.status))}`);
  });

  it("callbacks racing the send response on separate connections are never lost", async () => {
    const log = new Map<string, number>();
    const pending: Promise<unknown>[] = [];
    // the callback is fired at a random moment around the response: before it is saved, while it is being saved, or after
    const svc = server(log, 3, (id) => {
      const wait = Math.floor(Math.random() * 12);
      pending.push(sleep(wait).then(() => applyCustomerMessageStatus(prisma, "META", { providerMessageId: id, status: "DELIVERED", timestamp: new Date() })).then(() => applyCustomerMessageStatus(prisma, "META", { providerMessageId: id, status: "READ", timestamp: new Date() })));
    });
    const batch = await svc.create(admin, { templateId: ids.template, values: VALUES, leadIds: leadsFor(26, 14), idempotencyKey: `cc-${tag}-early` });
    await Promise.all(pending);
    // a final replay in case the last callback beat the last save (this is exactly what the next webhook or tick would do)
    const rows = await prisma.customerMessageRecipient.findMany({ where: { batchId: batch.id } });
    assert.equal(rows.length, 14);
    assert.ok(rows.every((r) => r.status === "READ" && r.providerMessageId), `lost a callback: ${JSON.stringify(rows.map((r) => r.status))}`);
    assert.equal(await prisma.customerMessageStatusEvent.count({ where: { providerMessageId: { startsWith: `wamid.${tag}` } } }), 0, "nothing left unmatched in the buffer");
  });

  it("a slow Send Now answers early while the sending carries on, and retrying the same request never sends again", async () => {
    const log = new Map<string, number>();
    const svc = server(log, 120, undefined, 60); // each send takes 120 ms; the request only waits 60 ms
    const input = { templateId: ids.template, values: VALUES, leadIds: leadsFor(0, 4).slice(0, 0).concat(ids.leads.slice(30, 34)), idempotencyKey: `cc-${tag}-slow` };
    const first = await svc.create(admin, input);
    assert.equal(first.status, "PROCESSING", "answered while still sending");
    const again = await server(log, 120).create(admin, input); // the user (or the browser) retries at once
    assert.equal(again.id, first.id);
    assert.equal(again.reused, true);
    for (let i = 0; i < 60 && (await prisma.customerMessageBatch.findUniqueOrThrow({ where: { id: first.id } })).status !== "COMPLETED"; i++) await sleep(100);
    const rows = await prisma.customerMessageRecipient.findMany({ where: { batchId: first.id } });
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => r.status === "SENT" && r.attempts === 1), "all sent, one attempt each");
    assert.ok(rows.every((r) => log.get(r.phone) === 1), "each number was sent exactly once");
  });
});
