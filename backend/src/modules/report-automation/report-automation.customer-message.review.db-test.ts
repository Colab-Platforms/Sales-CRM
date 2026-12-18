// WHAT WAS REVIEWED IS WHAT IS SENT: every template component changing between preview, confirmation, scheduling and sending; reused request keys; and a send interrupted by a process that dies.
// Real service and schema on the isolated database. Meta is a fake sender: NOTHING is sent anywhere.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { CustomerMessageService, STALE_BATCH_MS, STALE_SENDING_MS, type CustomerSendInput } from "./report-automation.customer-message.service.js";
import { changedParts, requestHashOf, reviewTokenOf, snapshotOf } from "./report-automation.customer-message.review.js";

class Rollback extends Error {}
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 120_000, maxWait: 30_000 });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}
after(() => prisma.$disconnect());

const BODY = "Hello {{name}}, your order {{order_number}} is ready for pickup today.";
const parts = {
  header: { type: "HEADER", format: "TEXT", text: "Order update" },
  body: { type: "BODY", text: BODY },
  footer: { type: "FOOTER", text: "Reply STOP to opt out" },
  buttons: { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Thanks" }, { type: "URL", text: "Our site", url: "https://example.com" }] },
};
const structure = (components: unknown[] = [parts.header, parts.body, parts.footer, parts.buttons]) => ({ providerStructure: { version: 1, components } }) as unknown as Prisma.InputJsonObject;
const VALUES = { name: "Asha", order_number: "A-1" };
const digits = () => String(7000000000 + Math.floor(Math.random() * 999_999_999));

/** Every way a template can differ from what was reviewed. `names` is the part the refusal must name. */
const CHANGES: { what: string; names: RegExp; data: Prisma.WhatsAppTemplateUpdateInput }[] = [
  { what: "header text", names: /header/, data: { components: structure([{ ...parts.header, text: "Payment reminder" }, parts.body, parts.footer, parts.buttons]) } },
  { what: "header removed", names: /header/, data: { components: structure([parts.body, parts.footer, parts.buttons]) } },
  { what: "header became an image", names: /header/, data: { components: structure([{ type: "HEADER", format: "IMAGE" }, parts.body, parts.footer, parts.buttons]) } },
  { what: "body text", names: /body/, data: { body: BODY.replace("ready for pickup", "cancelled"), components: structure([parts.header, { type: "BODY", text: BODY.replace("ready for pickup", "cancelled") }, parts.footer, parts.buttons]) } },
  { what: "footer text", names: /footer/, data: { components: structure([parts.header, parts.body, { ...parts.footer, text: "No replies" }, parts.buttons]) } },
  { what: "footer added", names: /footer|structure/, data: { components: structure([parts.header, parts.body, parts.footer, { type: "FOOTER", text: "Second" }, parts.buttons]) } },
  { what: "button label", names: /buttons/, data: { components: structure([parts.header, parts.body, parts.footer, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Cancel my order" }, parts.buttons.buttons[1]] }]) } },
  { what: "button address", names: /buttons/, data: { components: structure([parts.header, parts.body, parts.footer, { type: "BUTTONS", buttons: [parts.buttons.buttons[0], { type: "URL", text: "Our site", url: "https://elsewhere.example.org" }] }]) } },
  { what: "button order", names: /buttons/, data: { components: structure([parts.header, parts.body, parts.footer, { type: "BUTTONS", buttons: [parts.buttons.buttons[1], parts.buttons.buttons[0]] }]) } },
  { what: "variable order", names: /body|variables/, data: { body: "Your order {{order_number}} is ready for pickup today, {{name}}, thanks.", variables: ["order_number", "name"] } },
  { what: "variable name", names: /variables/, data: { body: BODY.replace("{{order_number}}", "{{order_ref}}"), variables: ["name", "order_ref"] } },
  { what: "language", names: /language/, data: { language: "hi" } },
  { what: "category", names: /category/, data: { category: "MARKETING" } },
  { what: "name", names: /name/, data: { name: `renamed_${randomUUID().slice(0, 8)}` } },
  { what: "a new kind of component", names: /structure/, data: { components: structure([parts.header, parts.body, parts.footer, parts.buttons, { type: "CAROUSEL" }]) } },
  { what: "structure no longer recorded", names: /body|header|footer|buttons|structure/, data: { components: {} } },
  { what: "approval withdrawn", names: /no longer approved/, data: { status: "DISABLED" } },
];

async function harness(tx: Prisma.TransactionClient, hook?: (sent: number, templateId: string) => Promise<void>) {
  const admin = await tx.user.create({ data: { name: "Admin", username: `rv-${randomUUID()}`, role: Role.ADMIN } });
  const phone = digits();
  const lead = async (n: number) => (await tx.lead.create({ data: { leadNumber: `RV-${randomUUID().slice(0, 12)}`, firstName: `R${n}`, mobile: String(Number(phone) + n), normalizedMobile: `+91${Number(phone) + n}` }, select: { id: true } })).id;
  const template = await tx.whatsAppTemplate.create({ data: { name: `rv_${randomUUID().slice(0, 10)}`, provider: "META", language: "en", category: "UTILITY", body: BODY, variables: ["name", "order_number"], status: "APPROVED", components: structure() } });
  const clock = { now: new Date("2026-12-01T05:00:00Z") };
  const sent: CustomerSendInput[] = [];
  const svc = new CustomerMessageService({ db: tx, now: () => clock.now, sender: async (i) => { sent.push(i); await hook?.(sent.length, template.id); return { providerMessageId: `wamid.rv.${randomUUID()}` }; } });
  const actor = { id: admin.id, role: admin.role, username: admin.username };
  const request = async (leadIds: string[], extra: { sendAt?: string | null; values?: Record<string, string>; key?: string } = {}) => {
    const preview = await svc.preview(template.id, extra.values ?? VALUES);
    return { templateId: template.id, values: extra.values ?? VALUES, leadIds, sendAt: extra.sendAt ?? null, idempotencyKey: extra.key ?? `rv-${randomUUID()}`, reviewToken: preview.reviewToken };
  };
  const later = () => new Date(clock.now.getTime() + 3_600_000).toISOString();
  return { actor, lead, template, clock, sent, svc, request, later };
}

describe("a template changed between preview and confirmation needs a new preview", () => {
  for (const change of CHANGES) {
    it(`${change.what}: send now and schedule are refused, nothing is stored or sent`, async () => {
      await inRollback(async (tx) => {
        const h = await harness(tx);
        const lead = await h.lead(1);
        const now = await h.request([lead]);
        const scheduled = await h.request([lead], { sendAt: h.later() });
        await tx.whatsAppTemplate.update({ where: { id: h.template.id }, data: change.data });
        for (const input of [now, scheduled]) {
          await assert.rejects(() => h.svc.create(h.actor, input), (e: any) => (e.statusCode === 409 && e.data?.code === "TEMPLATE_CHANGED") || (e.statusCode === 400 && /not approved|cannot|has not recorded|header|unsupported|CRM/i.test(e.message)));
          assert.equal(await tx.customerMessageBatch.count({ where: { idempotencyKey: input.idempotencyKey } }), 0);
        }
        assert.equal(h.sent.length, 0);
      });
    });
  }
  it("a missing or made-up review token is refused; a fresh preview of the new version is accepted", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const input = await h.request([await h.lead(1)]);
      for (const reviewToken of ["", "0".repeat(64)]) await assert.rejects(() => h.svc.create(h.actor, { ...input, reviewToken }), (e: any) => e.data?.code === "TEMPLATE_CHANGED");
      await tx.whatsAppTemplate.update({ where: { id: h.template.id }, data: { components: structure([parts.header, parts.body, { ...parts.footer, text: "New footer" }, parts.buttons]) } });
      const again = await h.request(input.leadIds, { key: input.idempotencyKey });
      assert.notEqual(again.reviewToken, input.reviewToken);
      assert.equal((await h.svc.create(h.actor, again)).recipients[0]!.status, "SENT");
      assert.equal(h.sent.length, 1);
    });
  });
  it("the same template read back from the database (JSON key order) keeps the same fingerprint", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const first = await h.svc.preview(h.template.id, VALUES);
      await tx.whatsAppTemplate.update({ where: { id: h.template.id }, data: { components: structure([parts.buttons, parts.footer, { text: BODY, type: "BODY" }, { text: "Order update", format: "TEXT", type: "HEADER" }]), lastSyncedAt: new Date() } });
      assert.equal((await h.svc.preview(h.template.id, VALUES)).reviewToken, first.reviewToken);
    });
  });
});

describe("a template changed after scheduling blocks the send and says why", () => {
  for (const change of CHANGES) {
    it(`${change.what}: the scheduled message is not sent`, async () => {
      await inRollback(async (tx) => {
        const h = await harness(tx);
        const batch = await h.svc.create(h.actor, await h.request([await h.lead(1), await h.lead(2)], { sendAt: h.later() }));
        await tx.whatsAppTemplate.update({ where: { id: h.template.id }, data: change.data });
        h.clock.now = new Date(h.clock.now.getTime() + 3_600_001);
        await h.svc.runDue();
        const rows = (await h.svc.getBatch(h.actor, batch.id)).recipients;
        assert.deepEqual(rows.map((r) => r.status), ["FAILED", "FAILED"]);
        for (const r of rows) {
          assert.match(r.error!, /nothing was sent/i);
          assert.match(r.error!, change.names);
        }
        assert.equal(h.sent.length, 0);
      });
    });
  }
  it("an unchanged template is sent, with the reviewed values in the reviewed order", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      await h.svc.create(h.actor, await h.request([await h.lead(1)], { sendAt: h.later() }));
      h.clock.now = new Date(h.clock.now.getTime() + 3_600_001);
      await h.svc.runDue();
      assert.deepEqual(h.sent.map((s) => [s.paramNames, s.params, s.languageCode]), [[["name", "order_number"], ["Asha", "A-1"], "en"]]);
    });
  });
  it("a row with no reviewed snapshot is never sent", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const batch = await h.svc.create(h.actor, await h.request([await h.lead(1)], { sendAt: h.later() }));
      await tx.$executeRaw`update customer_message_batches set template_snapshot = null where id = ${batch.id}::uuid`;
      h.clock.now = new Date(h.clock.now.getTime() + 3_600_001);
      await h.svc.runDue();
      assert.match((await h.svc.getBatch(h.actor, batch.id)).recipients[0]!.error!, /no record of the template version/);
      assert.equal(h.sent.length, 0);
    });
  });
  it("a change while a batch is going out stops the remaining recipients", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx, async (count, templateId) => { if (count === 1) await tx.whatsAppTemplate.update({ where: { id: templateId }, data: { components: structure([parts.header, parts.body, { ...parts.footer, text: "Changed mid-send" }, parts.buttons]) } }); });
      const batch = await h.svc.create(h.actor, await h.request([await h.lead(1), await h.lead(2), await h.lead(3)]));
      assert.deepEqual(batch.recipients.map((r) => r.status).sort(), ["FAILED", "FAILED", "SENT"]);
      assert.equal(h.sent.length, 1);
    });
  });
});

describe("edits after a send that got no answer never appear to have been sent", () => {
  it("the identical request returns the earlier batch (even after a template change); any change is refused and nothing more is sent", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx);
      const [a, b] = [await h.lead(1), await h.lead(2)];
      const original = await h.request([a]);
      const first = await h.svc.create(h.actor, original); // the browser never saw this answer
      const same = await h.svc.create(h.actor, { ...original, values: { order_number: "A-1 ", name: " Asha" }, leadIds: [a, a] });
      assert.deepEqual([same.id, same.reused], [first.id, true]);
      const edits = [
        { ...original, values: { ...VALUES, order_number: "A-2" } },
        { ...original, leadIds: [a, b] },
        { ...original, leadIds: [b] },
        { ...original, sendAt: h.later() },
        { ...original, reviewToken: "1".repeat(64) },
      ];
      for (const edited of edits) {
        await assert.rejects(() => h.svc.create(h.actor, edited), (e: any) => e.statusCode === 409 && e.data.code === "REQUEST_CHANGED" && e.data.batchId === first.id && /What you changed since then was NOT sent/.test(e.message));
      }
      await tx.whatsAppTemplate.update({ where: { id: h.template.id }, data: { status: "DISABLED" } });
      assert.equal((await h.svc.create(h.actor, original)).reused, true, "an identical repeat still finds its batch");
      assert.equal(h.sent.length, 1);
      assert.equal(await tx.customerMessageBatch.count({ where: { idempotencyKey: original.idempotencyKey } }), 1);
    });
  });
  it("two DIFFERENT requests racing on one key: exactly one is accepted, the other is told it was not sent", async () => {
    const tag = randomUUID().slice(0, 8);
    const admin = await prisma.user.create({ data: { name: "race", username: `rv-race-${tag}`, role: Role.ADMIN } });
    const t = await prisma.whatsAppTemplate.create({ data: { name: `rv_race_${tag}`, provider: "META", language: "en", category: "UTILITY", body: BODY, variables: ["name", "order_number"], status: "APPROVED", components: structure() } });
    const phone = digits();
    const lead = await prisma.lead.create({ data: { leadNumber: `RVR-${tag}`, firstName: "Race", mobile: phone, normalizedMobile: `+91${phone}` } });
    const sent: CustomerSendInput[] = [];
    try {
      const svc = new CustomerMessageService({ sender: async (i) => { sent.push(i); return { providerMessageId: `wamid.race.${tag}` }; } });
      const actor = { id: admin.id, role: admin.role, username: admin.username };
      const reviewToken = reviewTokenOf(t);
      const make = (n: string) => svc.create(actor, { templateId: t.id, values: { name: "Asha", order_number: n }, leadIds: [lead.id], idempotencyKey: `rv-race-${tag}`, reviewToken });
      const results = await Promise.allSettled([make("one"), make("two")]);
      assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
      assert.equal((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.data.code, "REQUEST_CHANGED");
      assert.equal(sent.length, 1);
    } finally {
      await prisma.customerMessageBatch.deleteMany({ where: { createdById: admin.id } });
      await prisma.lead.delete({ where: { id: lead.id } });
      await prisma.whatsAppTemplate.delete({ where: { id: t.id } });
      await prisma.user.delete({ where: { id: admin.id } });
    }
  });
  it("the request fingerprint ignores order and padding but not content", () => {
    const base = { templateId: "t", reviewToken: "r", values: { a: "1", b: "2" }, leadIds: ["x", "y"], sendAt: null };
    assert.equal(requestHashOf(base), requestHashOf({ ...base, values: { b: " 2", a: "1 " }, leadIds: ["y", "x", "y"], reportRecipientIds: [] }));
    for (const other of [{ ...base, values: { a: "1", b: "3" } }, { ...base, leadIds: ["x"] }, { ...base, reportRecipientIds: ["z"] }, { ...base, sendAt: "2026-12-02T00:00:00Z" }, { ...base, templateId: "u" }]) assert.notEqual(requestHashOf(base), requestHashOf(other));
    assert.deepEqual(changedParts(snapshotOf({ name: "n", language: "en", category: "UTILITY", body: BODY, variables: [], components: structure() }), snapshotOf({ name: "n", language: "en", category: "utility", body: BODY, variables: [], components: structure() })), []);
  });
});

describe("a send interrupted because the process died", () => {
  it("a REAL process killed in the middle of a send: that recipient becomes UNCERTAIN and is never sent again; the ones never started are sent once", { timeout: 120_000 }, async () => {
    const tag = randomUUID().slice(0, 8);
    const admin = await prisma.user.create({ data: { name: "kill", username: `rv-kill-${tag}`, role: Role.ADMIN } });
    const t = await prisma.whatsAppTemplate.create({ data: { name: `rv_kill_${tag}`, provider: "META", language: "en", category: "UTILITY", body: BODY, variables: ["name", "order_number"], status: "APPROVED", components: structure() } });
    const phone = Number(digits());
    const leads = [];
    for (let n = 1; n <= 3; n++) leads.push(await prisma.lead.create({ data: { leadNumber: `RVK-${tag}-${n}`, firstName: `K${n}`, mobile: String(phone + n), normalizedMobile: `+91${phone + n}` } }));
    const script = join(tmpdir(), `rv-kill-${tag}.mjs`);
    const module = (file: string) => pathToFileURL(fileURLToPath(new URL(file, import.meta.url))).href;
    // the child sends with a provider that never answers, says so, and waits to be killed
    writeFileSync(script, `const { CustomerMessageService } = await import(${JSON.stringify(module("./report-automation.customer-message.service.ts"))});
const svc = new CustomerMessageService({ sendNowWaitMs: 600000, sender: (i) => { process.stdout.write("SENDING " + i.to + "\\n"); return new Promise(() => {}); } });
setInterval(() => {}, 1000);
await svc.create(${JSON.stringify({ id: admin.id, role: admin.role, username: admin.username })}, ${JSON.stringify({ templateId: t.id, values: VALUES, leadIds: leads.map((l) => l.id), idempotencyKey: `rv-kill-${tag}`, reviewToken: reviewTokenOf(t) })});
`);
    try {
      const child = spawn(process.execPath, [...process.execArgv, script], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      let errors = "";
      child.stderr.on("data", (d) => (errors += d));
      const started = await new Promise<string>((resolve, reject) => {
        child.stdout.on("data", (d) => { output += d; const m = /SENDING (\+\d+)/.exec(output); if (m) resolve(m[1]!); });
        child.once("exit", (code) => reject(new Error(`the child exited (${code}) before sending: ${errors.slice(0, 800)}`)));
      });
      child.removeAllListeners("exit");
      const dead = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL"); // no shutdown handler, no cleanup
      await dead;

      const batch = await prisma.customerMessageBatch.findUniqueOrThrow({ where: { idempotencyKey: `rv-kill-${tag}` }, include: { recipients: true } });
      assert.deepEqual(batch.recipients.map((r) => r.status).sort(), ["QUEUED", "QUEUED", "SENDING"], "left exactly as the dead process left it");
      const resent: string[] = [];
      const clock = { now: new Date(Date.now() + Math.max(STALE_SENDING_MS, STALE_BATCH_MS) + 60_000) };
      const restarted = new CustomerMessageService({ now: () => clock.now, sender: async (i) => { resent.push(i.to); return { providerMessageId: `wamid.kill.${tag}.${resent.length}` }; } });
      for (let tick = 0; tick < 4; tick++) await restarted.runDue();
      await restarted.process(batch.id);
      const rows = await prisma.customerMessageRecipient.findMany({ where: { batchId: batch.id } });
      const interrupted = rows.find((r) => r.phone === started)!;
      assert.deepEqual([interrupted.status, interrupted.attempts], ["UNCERTAIN", 1]);
      assert.match(interrupted.error!, /may have been delivered, so it was not sent again/);
      assert.ok(!resent.includes(started), "the interrupted recipient was never sent again");
      assert.deepEqual(resent.slice().sort(), rows.filter((r) => r.phone !== started).map((r) => r.phone).sort(), "the two never started were sent exactly once each");
      // the browser retrying the same request afterwards gets the batch back and sends nothing
      const again = await restarted.create({ id: admin.id, role: admin.role, username: admin.username }, { templateId: t.id, values: VALUES, leadIds: leads.map((l) => l.id), idempotencyKey: `rv-kill-${tag}`, reviewToken: reviewTokenOf(t) });
      assert.equal(again.reused, true);
      assert.equal(resent.length, 2);
    } finally {
      rmSync(script, { force: true });
      await prisma.customerMessageBatch.deleteMany({ where: { createdById: admin.id } });
      await prisma.lead.deleteMany({ where: { id: { in: leads.map((l) => l.id) } } });
      await prisma.whatsAppTemplate.delete({ where: { id: t.id } });
      await prisma.user.delete({ where: { id: admin.id } });
    }
  });
});
