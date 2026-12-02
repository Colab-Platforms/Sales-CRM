// TEMPLATE LOADING AND VARIABLES, end to end: a (fake) Meta list in several pages -> the real sync -> the CRM tables -> the send list / template management -> preview, send now and scheduled send
// through the real Meta provider with a fake fetch. Isolated database, one rolled-back transaction per test; nothing is ever sent.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { MetaCloudApiProvider } from "../whatsapp/whatsapp.meta.provider.js";
import WhatsAppTemplateService from "../whatsapp/whatsapp.template.service.js";
import { ReviewedCustomerMessageService } from "./report-automation.customer-message.test-helpers.js";

class Rollback extends Error {}
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 180_000, maxWait: 30_000 });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}
after(() => prisma.$disconnect());

const tag = `tv${randomUUID().slice(0, 6)}`;
const vars = (n: number) => Array.from({ length: n }, (_, i) => `field_${String(i + 1).padStart(3, "0")}`);
// deliberately NOT alphabetical in the body: the order must be the template's, not a sorted one
const shuffled = (n: number) => vars(n).reverse();
const bodyOf = (names: string[]) => (names.length === 0 ? "A fixed notice with no variables." : `Report: ${names.map((v) => `item {{${v}}} noted`).join(", ")} today.`);

interface MetaRow { id: string; name: string; language: string; category: string; status: string; components: Record<string, unknown>[] }
const metaRow = (name: string, body: string, status = "APPROVED"): MetaRow => ({ id: `meta-${name}`, name, language: "en", category: "UTILITY", status, components: [{ type: "BODY", text: body }] });

/** A fake Graph API: the template list in pages of `per` (with paging.next on Meta's host), and a recorder for sends. */
function fakeMeta(rows: () => MetaRow[], per = 100) {
  const listCalls: string[] = [];
  const sends: any[] = [];
  const provider = new MetaCloudApiProvider({ accessToken: "EAA-test", appSecret: "s", verifyToken: "v", phoneNumberId: "1", businessAccountId: "2", graphApiVersion: "v21.0" } as never, {
    fetchImpl: (async (url: string, init?: { method?: string; body?: string }) => {
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      if (init?.method === "POST") { sends.push(JSON.parse(init.body!)); return json({ messages: [{ id: `wamid.${randomUUID()}` }] }); }
      listCalls.push(String(url));
      const page = Number(new URL(String(url)).searchParams.get("p") ?? "0");
      const all = rows();
      return json({ data: all.slice(page * per, (page + 1) * per), paging: (page + 1) * per < all.length ? { next: `https://graph.facebook.com/v21.0/2/message_templates?limit=100&p=${page + 1}` } : {} });
    }) as unknown as typeof fetch,
  });
  return { provider, listCalls, sends };
}

async function harness(tx: Prisma.TransactionClient, rows: () => MetaRow[], per?: number) {
  const u = (name: string, role: Role) => tx.user.create({ data: { name, username: `${tag}-${name[0]}-${randomUUID().slice(0, 12)}`, role } });
  const admin = await u("admin", Role.ADMIN);
  const manager = await u("manager", Role.MANAGER);
  const actor = (x: { id: string; role: Role; username: string }) => ({ id: x.id, role: x.role, username: x.username });
  const meta = fakeMeta(rows, per);
  const templates = new WhatsAppTemplateService(tx, () => null, async () => meta.provider);
  const messages = new ReviewedCustomerMessageService({
    db: tx,
    now: () => clock.now,
    sender: async (i) => ({ providerMessageId: (await meta.provider.sendTemplateMessage({ ...i, noRetry: true })).providerMessageId }),
  });
  const clock = { now: new Date() };
  const lead = await tx.lead.create({ data: { leadNumber: `${tag}-${randomUUID().slice(0, 10)}`, firstName: "T", mobile: "+919876511111", normalizedMobile: "+919876511111" }, select: { id: true } });
  const sync = () => templates.syncTemplates(actor(admin), "META");
  const approved = async () => (await messages.approvedTemplates()).filter((t) => t.name.startsWith(tag));
  /** Every page of template management, exactly as the screen loads it. */
  const managed = async (who: { id: string; role: Role; username: string }) => {
    const out: { id: string; name: string; status: string }[] = [];
    let totalPages = 1;
    for (let page = 1; page <= totalPages; page++) {
      const r = await templates.listTemplates(who, { page, pageSize: 100, provider: "META" } as never);
      totalPages = r.pagination.totalPages;
      out.push(...r.items);
    }
    return { rows: out.filter((t) => t.name.startsWith(tag)), totalPages };
  };
  return { A: actor(admin), M: actor(manager), meta, templates, messages, clock, lead, sync, approved, managed };
}

describe("templates: nothing is lost across pages", () => {
  it("syncs every page from Meta, lists every approved template for sending, and every status in management for Admin and Manager", async () => {
    await inRollback(async (tx) => {
      const rows = [
        ...Array.from({ length: 230 }, (_, i) => metaRow(`${tag}_ok_${String(i).padStart(3, "0")}`, "Hello {{name}}, this is a test message for you.")),
        ...["PENDING", "REJECTED", "DISABLED"].flatMap((s) => [metaRow(`${tag}_${s.toLowerCase()}_a`, "Hello {{name}}, a test message for you.", s), metaRow(`${tag}_${s.toLowerCase()}_b`, "Hello {{name}}, a test message for you.", s)]),
        metaRow(`${tag}_long`, "Report {{other_platforms_orders}} orders today for you."),
      ];
      const h = await harness(tx, () => rows);
      await tx.whatsAppTemplate.create({ data: { name: `${tag}_draft`, provider: "META", language: "en", body: "Hello {{name}}, draft text for you.", variables: ["name"], status: "DRAFT" } });
      const summary = await h.sync();
      assert.equal(summary.total, rows.length);
      assert.equal(h.meta.listCalls.length, 3, "all three Meta pages were read");

      const approved = await h.approved();
      assert.equal(approved.length, 231, "no cap at 8, 10, 20 or 100");
      assert.equal(approved.filter((t) => !t.sendProblem).length, 230);
      assert.deepEqual(approved.filter((t) => t.sendProblem).map((t) => t.name), [`${tag}_long`]);

      for (const who of [h.A, h.M]) {
        const { rows: seen, totalPages } = await h.managed(who);
        assert.ok(totalPages >= 3);
        assert.equal(seen.length, rows.length + 1, `${who.role}: every template, across pages`);
        assert.equal(new Set(seen.map((t) => t.id)).size, seen.length);
        const count = (s: string) => seen.filter((t) => t.status === s).length;
        assert.deepEqual([count("APPROVED"), count("PENDING"), count("REJECTED"), count("DISABLED"), count("DRAFT")], [231, 2, 2, 2, 1]);
      }
      // only approved templates can be previewed or sent, whatever their position
      for (const t of (await h.managed(h.A)).rows.filter((x) => x.status !== "APPROVED")) await assert.rejects(() => h.messages.preview(t.id, { name: "x" }), /not approved/);
    });
  });
});

describe("templates: every variable reaches the preview and Meta", () => {
  for (const n of [0, 1, 5, 10, 11, 25, 60]) {
    it(`${n} variables: one field each in template order, all in the preview, all sent now and when scheduled`, async () => {
      await inRollback(async (tx) => {
        const names = shuffled(n);
        const h = await harness(tx, () => [metaRow(`${tag}_v${n}`, bodyOf(names))]);
        await h.sync();
        const t = (await h.approved())[0]!;
        assert.equal(t.sendProblem, null);
        assert.deepEqual(t.fields.map((f) => f.name), names, "template order, nothing missing");
        assert.deepEqual(t.fields.map((f) => f.position), names.map((_, i) => i + 1));
        // typed in a different order
        const values = Object.fromEntries([...names].reverse().map((v) => [v, `VALUE(${v})`]));
        const preview = await h.messages.preview(t.id, values);
        assert.equal(preview.ok, true);
        assert.equal(preview.text.includes("{{"), false);
        for (const v of names) assert.ok(preview.text.includes(`VALUE(${v})`), v);

        const expected = names.map((v) => ({ type: "text", parameter_name: v, text: `VALUE(${v})` }));
        const check = (sent: any) => assert.deepEqual(sent.template.components[0]?.parameters ?? [], expected);
        const now = await h.messages.create(h.A, { templateId: t.id, values, leadIds: [h.lead.id], idempotencyKey: `k-${randomUUID()}` });
        assert.equal(now.recipients[0]!.status, "SENT");
        check(h.meta.sends[0]);
        const later = await h.messages.create(h.A, { templateId: t.id, values, leadIds: [h.lead.id], idempotencyKey: `k-${randomUUID()}`, sendAt: new Date(h.clock.now.getTime() + 3_600_000).toISOString() });
        assert.equal((later.values as unknown[]).length, n);
        h.clock.now = new Date(h.clock.now.getTime() + 3_600_001);
        await h.messages.runDue();
        assert.equal(h.meta.sends.length, 2);
        check(h.meta.sends[1]);
        if (n > 0) {
          const last = names[n - 1]!;
          await assert.rejects(() => h.messages.create(h.A, { templateId: t.id, values: { ...values, [last]: "" }, leadIds: [h.lead.id], idempotencyKey: `k-${randomUUID()}` }), /is required/, "the last variable is required too");
        }
      });
    });
  }

  it("a template with numbered or unreadable placeholders is never offered as sendable - nothing could be silently left out", async () => {
    await inRollback(async (tx) => {
      const rows = [metaRow(`${tag}_numbered`, "Hello {{1}}, your order {{2}} is on its way."), metaRow(`${tag}_mixed`, "Hello {{name}}, your total is {{Total-Amount}} rupees today."), metaRow(`${tag}_empty`, "Hello {{name}}, this {{}} is odd today.")];
      const h = await harness(tx, () => rows);
      await h.sync();
      const list = await h.approved();
      const by = (s: string) => list.find((t) => t.name.endsWith(s))!;
      assert.deepEqual(by("numbered").unsupportedPlaceholders, ["1", "2"]);
      assert.match(by("numbered").sendProblem!, /numbered placeholders \(\{\{1\}\}, \{\{2\}\}\)/);
      assert.deepEqual(by("mixed").unsupportedPlaceholders, ["Total-Amount"]);
      assert.match(by("mixed").sendProblem!, /\{\{Total-Amount\}\}/);
      assert.deepEqual(by("empty").unsupportedPlaceholders, [""]);
      for (const t of list) {
        await assert.rejects(() => h.messages.preview(t.id, { name: "x" }), (e: any) => e.statusCode === 400);
        for (const sendAt of [null, new Date(Date.now() + 3_600_000).toISOString()]) await assert.rejects(() => h.messages.create(h.A, { templateId: t.id, values: { name: "x" }, leadIds: [h.lead.id], sendAt, idempotencyKey: `k-${randomUUID()}` }), (e: any) => e.statusCode === 400);
      }
      assert.equal(h.meta.sends.length, 0);
    });
  });

  it("after a sync changes a template's variables or status, the send list follows: new fields in the new order; a withdrawn template disappears and cannot be sent", async () => {
    await inRollback(async (tx) => {
      let rows = [metaRow(`${tag}_change`, bodyOf(["first", "second"])), metaRow(`${tag}_gone`, bodyOf(["first"]))];
      const h = await harness(tx, () => rows);
      await h.sync();
      const before = await h.approved();
      const gone = before.find((t) => t.name.endsWith("gone"))!;
      rows = [metaRow(`${tag}_change`, bodyOf(["third", "first", "second"])), metaRow(`${tag}_gone`, bodyOf(["first"]), "REJECTED")];
      await h.sync();
      const afterSync = await h.approved();
      assert.deepEqual(afterSync.map((t) => t.name), [`${tag}_change`]);
      assert.deepEqual(afterSync[0]!.fields.map((f) => f.name), ["third", "first", "second"]);
      await assert.rejects(() => h.messages.create(h.A, { templateId: gone.id, values: { first: "x" }, leadIds: [h.lead.id], idempotencyKey: `k-${randomUUID()}` }), /not approved/);
    });
  });

  it("a stored variable list that fell behind the body can never drop a field", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx, () => []);
      await tx.whatsAppTemplate.create({ data: { name: `${tag}_stale`, provider: "META", language: "en", body: bodyOf(["a_one", "b_two", "c_three"]), variables: ["a_one"], status: "APPROVED", components: { providerStructure: { version: 1, components: [{ type: "BODY", text: bodyOf(["a_one", "b_two", "c_three"]) }] } } } });
      assert.deepEqual((await h.approved())[0]!.fields.map((f) => f.name), ["a_one", "b_two", "c_three"]);
    });
  });
});

describe("templates: header, footer and buttons (from the real sync)", () => {
  const text = "Hello {{name}}, your order is ready for pickup today.";
  const row = (suffix: string, extra: Record<string, unknown>[], category = "UTILITY"): MetaRow => ({ ...metaRow(`${tag}_${suffix}`, text), category, components: [{ type: "BODY", text }, ...extra] });
  const supported = () => [
    row("plain", []),
    row("static_all", [{ type: "HEADER", format: "TEXT", text: "Order update" }, { type: "FOOTER", text: "Reply STOP to opt out" }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Thanks" }, { type: "URL", text: "Visit", url: "https://example.com/help" }, { type: "PHONE_NUMBER", text: "Call", phone_number: "+910000000000" }] }]),
  ];
  const unsupported = () => [
    row("header_var", [{ type: "HEADER", format: "TEXT", text: "Update {{city}}" }]),
    row("image", [{ type: "HEADER", format: "IMAGE", example: { header_handle: ["x"] } }]),
    row("video", [{ type: "HEADER", format: "VIDEO" }]),
    row("document", [{ type: "HEADER", format: "DOCUMENT" }]),
    row("dyn_url", [{ type: "BUTTONS", buttons: [{ type: "URL", text: "Track", url: "https://example.com/t/{{1}}" }] }]),
    row("copy_code", [{ type: "BUTTONS", buttons: [{ type: "COPY_CODE", example: "ABC" }] }]),
    row("flow", [{ type: "HEADER", format: "TEXT", text: "Static" }, { type: "BUTTONS", buttons: [{ type: "FLOW", text: "Book" }] }]),
    row("carousel", [{ type: "CAROUSEL", cards: [] }]),
    row("auth", [], "AUTHENTICATION"),
  ];

  it("supported structures are available with their fixed parts in the preview; every unsupported one is blocked with its reason - preview, Send Now and Schedule alike", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx, () => [...supported(), ...unsupported()]);
      await h.sync();
      const list = await h.approved();
      const by = (suffix: string) => list.find((t) => t.name === `${tag}_${suffix}`)!;
      assert.deepEqual(list.filter((t) => !t.sendProblem).map((t) => t.name).sort(), [`${tag}_plain`, `${tag}_static_all`]);
      const expectReason: Record<string, RegExp> = { header_var: /text header contains a variable/, image: /image header/, video: /video header/, document: /document header/, dyn_url: /dynamic address/, copy_code: /copy-code button/, flow: /WhatsApp Flow button/, carousel: /CAROUSEL/, auth: /authentication/ };
      for (const [suffix, reason] of Object.entries(expectReason)) {
        const t = by(suffix);
        assert.match(t.sendProblem!, reason, suffix);
        assert.match(t.structureProblems.join(" "), reason);
        await assert.rejects(() => h.messages.preview(t.id, { name: "A" }), (e: any) => e.statusCode === 400 && reason.test(e.message), `${suffix}: preview`);
        for (const sendAt of [null, new Date(h.clock.now.getTime() + 3_600_000).toISOString()]) await assert.rejects(() => h.messages.create(h.A, { templateId: t.id, values: { name: "A" }, leadIds: [h.lead.id], sendAt, idempotencyKey: `k-${randomUUID()}` }), (e: any) => e.statusCode === 400 && reason.test(e.message), `${suffix}: ${sendAt ? "schedule" : "send"}`);
      }
      assert.equal(h.meta.sends.length, 0);

      const full = by("static_all");
      const preview = await h.messages.preview(full.id, { name: "Asha" });
      assert.deepEqual(preview.parts, { header: "Order update", footer: "Reply STOP to opt out", buttons: ["Thanks", "Visit", "Call"] });
      const sent = await h.messages.create(h.A, { templateId: full.id, values: { name: "Asha" }, leadIds: [h.lead.id], idempotencyKey: `k-${randomUUID()}` });
      assert.equal(sent.recipients[0]!.status, "SENT");
      assert.deepEqual(h.meta.sends[0].template.components, [{ type: "body", parameters: [{ type: "text", parameter_name: "name", text: "Asha" }] }], "static header / footer / buttons need no payload component");
    });
  });

  it("a scheduled message is re-validated when it goes out: a header or dynamic button added since, or a changed text, sends nothing", async () => {
    await inRollback(async (tx) => {
      let rows = [row("gets_button", []), row("gets_text", []), row("stays", [])];
      const h = await harness(tx, () => rows);
      await h.sync();
      const at = new Date(h.clock.now.getTime() + 3_600_000).toISOString();
      const ids: Record<string, string> = {};
      for (const suffix of ["gets_button", "gets_text", "stays"]) {
        const t = (await h.approved()).find((x) => x.name === `${tag}_${suffix}`)!;
        ids[suffix] = (await h.messages.create(h.A, { templateId: t.id, values: { name: "A" }, leadIds: [h.lead.id], sendAt: at, idempotencyKey: `k-${randomUUID()}` })).id;
      }
      const newText = "Hello {{name}}, your order was cancelled today, sorry.";
      rows = [row("gets_button", [{ type: "BUTTONS", buttons: [{ type: "URL", text: "Track", url: "https://example.com/{{1}}" }] }]), { ...row("gets_text", []), components: [{ type: "BODY", text: newText }] }, row("stays", [])];
      assert.equal((await h.sync()).updated, 2, "a structure change counts as an update");
      h.clock.now = new Date(h.clock.now.getTime() + 3_600_001);
      await h.messages.runDue();
      const result = async (k: string) => (await h.messages.getBatch(h.A, ids[k]!)).recipients[0]!;
      assert.equal((await result("gets_button")).status, "FAILED");
      assert.match((await result("gets_button")).error!, /changed after this message was reviewed \(buttons\), so nothing was sent/);
      assert.match((await result("gets_text")).error!, /changed after this message was reviewed/);
      assert.equal((await result("stays")).status, "SENT");
      assert.equal(h.meta.sends.length, 1);
    });
  });

  it("a template synced before structures were recorded is blocked until the next sync, which also keeps locally written header / footer / examples", async () => {
    await inRollback(async (tx) => {
      const h = await harness(tx, () => [row("old", [{ type: "FOOTER", text: "From Meta" }])]);
      await tx.whatsAppTemplate.create({ data: { name: `${tag}_old`, provider: "META", providerTemplateId: `meta-${tag}_old`, language: "en", category: "UTILITY", body: text, variables: ["name"], status: "APPROVED", components: { footer: "Local footer", bodyExamples: { name: "Priya" } } } });
      assert.match((await h.approved())[0]!.sendProblem!, /has not recorded.*Press Sync from Meta/);
      await h.sync();
      const t = (await h.approved())[0]!;
      assert.equal(t.sendProblem, null);
      assert.equal(t.parts.footer, "From Meta", "what Meta holds is what is shown");
      const stored = (await tx.whatsAppTemplate.findUniqueOrThrow({ where: { id: t.id } })).components as Record<string, unknown>;
      assert.equal(stored.footer, "Local footer");
      assert.deepEqual(stored.bodyExamples, { name: "Priya" });
    });
  });
});
