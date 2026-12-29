// STOP replies. Both sides of the CRM send from ONE WhatsApp number, so an opt-out belongs to the PHONE, not to one lead on one side: a STOP is recorded on every lead with that phone on both sides,
// and every bulk sender asks optedOutLeadIds(), which also covers a lead that got the same phone later (a new import, a duplicate),
// even when the lead that said STOP has been deleted.
import { normalizeMobile } from "@/lib/leadIdentity.js";
import type { DbClient } from "@/lib/leadScope.js";
import { logger } from "@/utils/logger.js";
import { clientFor, isAiAdoptionEnabled } from "../workspace/workspace.clients.js";
import { isAiAdoption } from "../workspace/workspace.context.js";
import { AI_ADOPTION_TRIES } from "../workspace/workspace.whatsapp-router.js";
import { legacyMatchCandidates } from "./whatsapp.matching.js";

export const OPTED_OUT_REASON = "Opted out of WhatsApp messages";
const SOURCE = "WHATSAPP_REPLY";
const CHANNEL = "WHATSAPP";
const CHUNK = 1000;

// The whole message must be one of these: "please stop calling me at night" is a conversation, not an opt-out. "stop promotions" is the label of Meta's own button.
const OPT_OUT = new Set(["stop", "stop all", "stop promotions", "unsubscribe", "opt out"]);
const OPT_IN = new Set(["start", "start promotions"]);

export function consentKeyword(text: string | null | undefined): "OPTED_OUT" | "OPTED_IN" | null {
  const words = (text ?? "").trim().toLowerCase().replace(/[\s.!,]+$/, "").replace(/\s+/g, " ");
  return OPT_OUT.has(words) ? "OPTED_OUT" : OPT_IN.has(words) ? "OPTED_IN" : null;
}

/** Records a STOP / START reply on every lead with this phone, on both sides; any other text does nothing. `at` is when the customer wrote it: an old message delivered again never undoes a newer choice.
 *  Throws when a side cannot be written, so that the delivery is retried - but for AI Adoption only on the first tries (`attempt`): a lasting problem there must not hold up the main CRM. */
export async function applyConsentKeyword(from: string, text: string | null | undefined, at: Date, attempt = 1): Promise<void> {
  const status = consentKeyword(text);
  const phone = normalizeMobile(from);
  if (!status || !phone) return;

  await applyOn(clientFor("main"), phone, status, at);
  if (!isAiAdoptionEnabled()) return;
  try {
    await applyOn(clientFor("ai_adoption"), phone, status, at);
  } catch (error) {
    if (attempt < AI_ADOPTION_TRIES) throw error;
    logger.error(`A WhatsApp ${status === "OPTED_OUT" ? "STOP" : "START"} could not be recorded for AI Adoption; it is recorded in the main CRM`, error);
  }
}

async function applyOn(db: DbClient, phone: string, status: "OPTED_OUT" | "OPTED_IN", at: Date): Promise<void> {
  const leads = await db.lead.findMany({
    where: { normalizedMobile: { in: legacyMatchCandidates(phone) } },
    select: { id: true, communicationPreferences: { where: { channel: CHANNEL }, select: { status: true, consentAt: true, optedOutAt: true } } },
  });
  // On no list (any more): keep the number itself, in case it is imported later.
  if (status === "OPTED_OUT" && leads.length === 0) await db.whatsAppOptOut.createMany({ data: [{ phone, optedOutAt: at }], skipDuplicates: true });
  for (const { id: leadId, communicationPreferences: [current] } of leads) {
    const where = { leadId_channel: { leadId, channel: CHANNEL } } as const;
    if (status === "OPTED_OUT") {
      if (current?.status === "OPTED_OUT" || (current?.consentAt && current.consentAt > at)) continue;
      const data = { status, optedOutAt: at, source: SOURCE };
      await db.communicationPreference.upsert({ where, create: { leadId, channel: CHANNEL, ...data }, update: data });
    } else {
      // START only undoes an opt-out. From anyone else it is just a word, and must not be stored as consent.
      if (current?.status !== "OPTED_OUT" || (current.optedOutAt && current.optedOutAt > at)) continue;
      await db.communicationPreference.update({ where, data: { status, consentAt: at, optedOutAt: null, source: SOURCE } });
    }
  }
  if (status === "OPTED_IN") await db.whatsAppOptOut.deleteMany({ where: { phone, optedOutAt: { lte: at } } });
}

/** Call before deleting these leads (in the same transaction): their opt-outs are deleted with them, but the numbers must stay opted out. */
export async function keepOptOutsOfDeletedLeads(tx: DbClient, leadIds: string[]): Promise<void> {
  const optedOut = await tx.communicationPreference.findMany({ where: { leadId: { in: leadIds }, channel: CHANNEL, status: "OPTED_OUT" }, select: { optedOutAt: true, updatedAt: true, lead: { select: { normalizedMobile: true } } } });
  const data = optedOut.flatMap((p) => {
    const phone = normalizeMobile(p.lead.normalizedMobile ?? "");
    return phone ? [{ phone, optedOutAt: p.optedOutAt ?? p.updatedAt }] : [];
  });
  if (data.length > 0) await tx.whatsAppOptOut.createMany({ data, skipDuplicates: true });
}

/** The phones, of these, that are opted out on the side `db` belongs to: on any lead there, or on one deleted since. */
async function optedOutPhones(db: DbClient, phones: string[]): Promise<string[]> {
  if (phones.length === 0) return [];
  const onLeads = await db.communicationPreference.findMany({ where: { channel: CHANNEL, status: "OPTED_OUT", lead: { normalizedMobile: { in: phones.flatMap(legacyMatchCandidates) } } }, select: { lead: { select: { normalizedMobile: true } } } });
  const ofDeletedLeads = await db.whatsAppOptOut.findMany({ where: { phone: { in: phones } }, select: { phone: true } });
  return [...onLeads.map((p) => normalizeMobile(p.lead.normalizedMobile ?? "") ?? ""), ...ofDeletedLeads.map((row) => row.phone)];
}

const AI_ADOPTION_PAUSE_MS = 60_000;
const unreachableUntil = new WeakMap<object, number>();

/** What the other side knows. The main CRM must keep sending when AI Adoption's database cannot answer: it then goes by its own records (a STOP is written to both sides) and asks again after a minute,
 *  so that a big send does not wait for a timeout at every message. AI Adoption never sends without the main CRM's answer. */
async function optedOutOnOtherSide(phones: string[]): Promise<string[]> {
  if (!isAiAdoptionEnabled()) return [];
  if (isAiAdoption()) return optedOutPhones(clientFor("main"), phones);
  const ai = clientFor("ai_adoption");
  if ((unreachableUntil.get(ai) ?? 0) > Date.now()) return [];
  try {
    return await optedOutPhones(ai, phones);
  } catch (error) {
    unreachableUntil.set(ai, Date.now() + AI_ADOPTION_PAUSE_MS);
    logger.error("AI Adoption's opt-outs could not be read; the main CRM goes by its own for a minute", error);
    return [];
  }
}

/** Which of these leads (of the side `db` belongs to) must not get a bulk message: opted out themselves, or their phone is opted out on either side. */
export async function optedOutLeadIds(db: DbClient, leadIds: string[]): Promise<Set<string>> {
  const result = new Set<string>();
  for (let i = 0; i < leadIds.length; i += CHUNK) {
    const ids = leadIds.slice(i, i + CHUNK);
    const leads = (await db.lead.findMany({ where: { id: { in: ids } }, select: { id: true, normalizedMobile: true } })).map((lead) => ({ id: lead.id, phone: normalizeMobile(lead.normalizedMobile ?? "") }));
    const phones = [...new Set(leads.flatMap((lead) => (lead.phone ? [lead.phone] : [])))];

    const own = await db.communicationPreference.findMany({ where: { leadId: { in: ids }, channel: CHANNEL, status: "OPTED_OUT" }, select: { leadId: true } });
    const optedOut = new Set([...(await optedOutPhones(db, phones)), ...(await optedOutOnOtherSide(phones))]);
    for (const { leadId } of own) result.add(leadId);
    for (const lead of leads) if (lead.phone && optedOut.has(lead.phone)) result.add(lead.id);
  }
  return result;
}
