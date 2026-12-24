// WhatsApp "Yes, I'm Interested" leads in the Leads list (isolated crm_iso only). Creates and removes its own data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { prisma } from "../../lib/prisma.js";
import { Role } from "../../../generated/prisma/enums.js";
import { segmentLeadWhere } from "../manager/manager.segment-report.js";
import { recordDistributorInterest } from "../whatsapp/whatsapp.followup.service.js";
import LeadService from "./lead.service.js";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "")) throw new Error("GUARD: this test only runs against the isolated database");

const tag = randomUUID().slice(0, 6);
const TOKEN = `WI${tag}`;
const svc = new LeadService();
const id: Record<string, string> = {};
const leadIds: string[] = [];
let admin: any;
let manager: any;

async function lead(key: string, opts: { source: string; tap?: "NOW" | "OLD"; otherButton?: boolean; cart?: boolean; customer?: boolean; managed?: boolean; templateOnly?: boolean }) {
  const mobile = `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  const l = await prisma.lead.create({
    data: {
      leadNumber: `WI-${tag}-${key}`, firstName: `${TOKEN}${key}`, mobile, normalizedMobile: mobile, sourceId: opts.source,
      lifecycleStage: opts.customer ? "CUSTOMER" : "LEAD", assignedManagerId: opts.managed ? manager.id : null,
      segments: { create: { segmentId: id.segment! } },
    },
    select: { id: true },
  });
  id[key] = l.id;
  leadIds.push(l.id);
  if (opts.cart) await prisma.abandonment.create({ data: { leadId: l.id, type: "CHECKOUT", referenceType: "Test", referenceId: `${tag}-${key}`, detectedAt: new Date(), status: "ACTIVE" } });
  // A bulk template send alone also lists the conversation under Lead Distributors.
  if (opts.tap || opts.otherButton || opts.templateOnly) await prisma.whatsAppConversation.create({ data: { leadId: l.id, provider: "META", distributorSince: opts.templateOnly ? new Date() : null } });
  if (opts.tap || opts.otherButton) {
    const payload = opts.otherButton ? "OTHER" : opts.tap === "OLD" ? "DISTRIBUTOR_INTERESTED" : "Yes, I'm Interested";
    const m = await prisma.whatsAppMessage.create({ data: { leadId: l.id, provider: "META", providerMessageId: `wamid.${randomUUID()}`, direction: "INBOUND", messageType: "INTERACTIVE", status: "RECEIVED", interactive: { kind: "BUTTON_REPLY", text: "Yes, I'm Interested", payload } }, select: { id: true } });
    // OLD = tapped before the automation existed: only the message is there.
    if (opts.tap === "NOW") await recordDistributorInterest(prisma, { leadId: l.id, messageId: m.id, text: "Yes, I'm Interested" });
  }
}

const list = async (user: any, query: object = {}) => {
  const r = await svc.listLeads(user, { page: 1, limit: 50, search: TOKEN, ...query } as never);
  assert.equal(r.pagination.total, r.data.length);
  return r.data as any[];
};
const keys = (rows: { id: string }[]) => rows.map((r) => Object.keys(id).find((k) => id[k] === r.id)!).sort();

before(async () => {
  const user = async (key: string, role: Role) => {
    const u = await prisma.user.create({ data: { name: key, username: `wi-${tag}-${key}`, role }, select: { id: true } });
    return { id: u.id, role, username: key };
  };
  admin = await user("admin", Role.ADMIN);
  manager = await user("manager", Role.MANAGER);
  id.csv = (await prisma.source.create({ data: { name: `CSV ${tag}`, type: "CSV" }, select: { id: true } })).id;
  id.wa = (await prisma.source.create({ data: { name: `WhatsApp ${tag}`, type: "WHATSAPP" }, select: { id: true } })).id;
  id.segment = (await prisma.segment.create({ data: { name: `WI ${tag}`, nameKey: `wi ${tag}` }, select: { id: true } })).id;
  await lead("plain", { source: id.csv });
  await lead("inbound", { source: id.wa });
  await lead("tapped", { source: id.csv, tap: "NOW", managed: true });
  await lead("oldTap", { source: id.csv, tap: "OLD" });
  await lead("otherButton", { source: id.csv, otherButton: true });
  await lead("templateOnly", { source: id.csv, templateOnly: true });
  await lead("cart", { source: id.csv, cart: true });
  await lead("cartTapped", { source: id.csv, cart: true, tap: "NOW" });
  await lead("customer", { source: id.csv, customer: true });
  await lead("customerTapped", { source: id.csv, customer: true, tap: "NOW" });
});

after(async () => {
  const where = { leadId: { in: leadIds } };
  await prisma.whatsAppFollowupRun.deleteMany({ where });
  await prisma.activity.deleteMany({ where });
  await prisma.whatsAppMessage.deleteMany({ where });
  await prisma.whatsAppConversation.deleteMany({ where });
  await prisma.abandonment.deleteMany({ where });
  await prisma.leadSegment.deleteMany({ where });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.segment.deleteMany({ where: { id: id.segment } });
  await prisma.source.deleteMany({ where: { id: { in: [id.csv!, id.wa!] } } });
  await prisma.user.deleteMany({ where: { username: { startsWith: `wi-${tag}-` } } });
  await prisma.$disconnect();
});

const LISTED = ["cartTapped", "customerTapped", "inbound", "oldTap", "otherButton", "plain", "tapped", "templateOnly"];
const TAPPED = ["cartTapped", "customerTapped", "oldTap", "tapped"];

describe("leads who tapped I'm Interested on WhatsApp", () => {
  it("are all listed, even from an abandoned cart or already a customer; other carts and customers stay out", async () => {
    assert.deepEqual(keys(await list(admin)), LISTED);
  });
  it("match the WhatsApp source along with the leads WhatsApp created; a template alone or another button does not", async () => {
    assert.deepEqual(keys(await list(admin, { sourceId: id.wa })), [...TAPPED, "inbound"].sort());
  });
  it("keep their own source, and still match it", async () => {
    const rows = await list(admin, { sourceId: id.csv });
    assert.deepEqual(keys(rows), LISTED.filter((k) => k !== "inbound"));
    assert.equal(rows.find((r) => r.id === id.tapped).source.id, id.csv);
  });
  it("are marked in the list", async () => {
    assert.deepEqual(keys((await list(admin)).filter((r) => r.whatsappInterested)), TAPPED);
  });
  it("combine with other filters and stay inside a manager's own leads", async () => {
    assert.deepEqual(keys(await list(manager, { sourceId: id.wa })), ["tapped"]);
    assert.deepEqual(keys(await list(admin, { sourceId: id.wa, managerId: "NONE" })), ["cartTapped", "customerTapped", "inbound", "oldTap"]);
    assert.deepEqual(keys(await list(admin, { lifecycleStage: "CUSTOMER" })), ["customer", "customerTapped"]);
  });
  it("select-all by filter covers exactly the listed leads", async () => {
    const ids = await svc.resolveLeadIds(admin, { search: TOKEN, sourceId: id.wa });
    assert.deepEqual(keys(ids.map((x) => ({ id: x }))), [...TAPPED, "inbound"].sort());
  });
  it("bulk delete by filter never takes abandoned-cart or customer records", async () => {
    assert.equal((await svc.previewBulkDelete(admin, { filter: { search: TOKEN, sourceId: id.wa } })).matched, 3); // inbound, oldTap, tapped
    assert.equal((await svc.previewBulkDelete(admin, { filter: { search: TOKEN } })).matched, 6);
  });
  it("the segment report lists the same leads, and excludes exactly the rest", async () => {
    const report = (p: "listed" | "excluded") => prisma.lead.findMany({ where: segmentLeadWhere(admin, { segmentId: id.segment, callStatus: "ALL" } as never, p), select: { id: true } });
    assert.deepEqual(keys(await report("listed")), LISTED);
    assert.deepEqual(keys(await report("excluded")), ["cart", "customer"]);
  });
});
