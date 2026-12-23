// Classifying earlier taps (isolated crm_iso only). Creates and removes its own leads.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { prisma } from "../../lib/prisma.js";
import { classifyTappedConversations, findTappedUnclassified } from "./whatsapp.distributor-classify.js";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "")) throw new Error("GUARD: this test only runs against the isolated database");

const tag = randomUUID().slice(0, 6);
const leadIds: string[] = [];
let seq = 0;
async function lead(label: string, opts: { run?: boolean; tapMessage?: boolean; sentTemplateOnly?: boolean }) {
  const mobile = `+9196${String(10 + Math.floor(Math.random() * 80))}${String(300_000 + seq++).slice(-6)}`;
  const l = await prisma.lead.create({ data: { leadNumber: `CL-${tag}-${label}`, firstName: label, lastName: "Classify", mobile, normalizedMobile: mobile, workingStatus: "RINGING" }, select: { id: true } });
  leadIds.push(l.id);
  await prisma.whatsAppConversation.create({ data: { leadId: l.id, provider: "META" } });
  const msg = (data: object) => prisma.whatsAppMessage.create({ data: { provider: "META", providerMessageId: `wamid.CL-${randomUUID()}`, leadId: l.id, status: "SENT", ...data } as never, select: { id: true } });
  if (opts.sentTemplateOnly) await msg({ direction: "OUTBOUND", messageType: "TEMPLATE", templateName: "distributor_followup" });
  if (opts.run || opts.tapMessage) {
    const tap = await msg({ direction: "INBOUND", messageType: "INTERACTIVE", status: "RECEIVED", interactive: { kind: "BUTTON_REPLY", text: "Yes, I'm Interested", payload: opts.tapMessage ? "DISTRIBUTOR_INTERESTED" : "OTHER" } });
    if (opts.run) await prisma.whatsAppFollowupRun.create({ data: { flow: "DISTRIBUTOR_INFO", leadId: l.id, triggerMessageId: tap.id, templateName: "x", status: "BLOCKED", reason: "test" } });
  }
  return l.id;
}
const flagged = async (id: string) => (await prisma.whatsAppConversation.findUnique({ where: { leadId: id } }))?.distributorSince ?? null;

after(async () => {
  await prisma.whatsAppFollowupRun.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.whatsAppMessage.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.whatsAppConversation.deleteMany({ where: { leadId: { in: leadIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.$disconnect();
});

describe("classifying distributor conversations that tapped before flagging existed", () => {
  it("flags only conversations with real tap evidence, never one that merely received the template or tapped another button", async () => {
    const withRun = await lead("Run", { run: true, tapMessage: true });
    const withTapOnly = await lead("TapOnly", { tapMessage: true });
    const otherButton = await lead("OtherBtn", { run: true }); // a button tap with a different payload (a run exists only because the test created it)
    const templateOnly = await lead("TemplateOnly", { sentTemplateOnly: true });
    const mine = new Set([withRun, withTapOnly, otherButton, templateOnly]);

    const found = (await findTappedUnclassified(prisma)).filter((c) => mine.has(c.leadId)).map((c) => c.leadId).sort();
    assert.deepEqual(found, [withRun, withTapOnly, otherButton].sort(), "a follow-up run or a distributor-payload tap is the evidence");
    assert.equal(await flagged(withRun), null, "listing changes nothing");

    await prisma.whatsAppConversation.update({ where: { leadId: otherButton }, data: { distributorSince: new Date("2026-01-01") } }); // already flagged: must keep its time
    assert.ok((await classifyTappedConversations(prisma)) >= 2);
    assert.ok(await flagged(withRun));
    assert.ok(await flagged(withTapOnly));
    assert.equal((await flagged(otherButton))!.toISOString(), "2026-01-01T00:00:00.000Z", "an existing flag is never overwritten");
    assert.equal(await flagged(templateOnly), null, "a template sent without any tap is not enough");
    assert.equal(await classifyTappedConversations(prisma), 0, "repeating changes nothing");
  });
});
