// STOP replies. Both sides of the CRM send from ONE WhatsApp number, so an opt-out belongs to the PHONE, not to one lead on one side: a STOP is recorded on every lead with that phone on both sides,
// and every bulk sender asks optedOutLeadIds(), which also covers a lead that got the same phone later (a new import, a duplicate).
import { normalizeMobile } from "@/lib/leadIdentity.js";
import type { DbClient } from "@/lib/leadScope.js";
import { clientFor, isAiAdoptionEnabled } from "../workspace/workspace.clients.js";
import { isAiAdoption } from "../workspace/workspace.context.js";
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

/** Records a STOP / START reply on every lead with this phone, on both sides; any other text does nothing. `at` is when the customer wrote it: an old message delivered again never undoes a newer choice. */
export async function applyConsentKeyword(from: string, text: string | null | undefined, at: Date): Promise<void> {
  const status = consentKeyword(text);
  const phone = normalizeMobile(from);
  if (!status || !phone) return;

  for (const db of [clientFor("main"), ...(isAiAdoptionEnabled() ? [clientFor("ai_adoption")] : [])]) {
    const leads = await db.lead.findMany({
      where: { normalizedMobile: { in: legacyMatchCandidates(phone) } },
      select: { id: true, communicationPreferences: { where: { channel: CHANNEL }, select: { status: true, consentAt: true, optedOutAt: true } } },
    });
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
  }
}

/** Which of these leads (of the side `db` belongs to) must not get a bulk message: opted out themselves, or their phone is opted out on any lead of either side. */
export async function optedOutLeadIds(db: DbClient, leadIds: string[]): Promise<Set<string>> {
  const result = new Set<string>();
  const otherSide = isAiAdoptionEnabled() ? clientFor(isAiAdoption() ? "main" : "ai_adoption") : null;
  const optedOut = { channel: CHANNEL, status: "OPTED_OUT" } as const;
  const select = { leadId: true, lead: { select: { normalizedMobile: true } } } as const;

  for (let i = 0; i < leadIds.length; i += CHUNK) {
    const ids = leadIds.slice(i, i + CHUNK);
    const leads = (await db.lead.findMany({ where: { id: { in: ids } }, select: { id: true, normalizedMobile: true } })).map((lead) => ({ id: lead.id, phone: normalizeMobile(lead.normalizedMobile ?? "") }));
    const samePhone = { lead: { normalizedMobile: { in: leads.flatMap((lead) => (lead.phone ? legacyMatchCandidates(lead.phone) : [])) } } };
    const here = await db.communicationPreference.findMany({ where: { ...optedOut, OR: [{ leadId: { in: ids } }, samePhone] }, select });
    const there = otherSide ? await otherSide.communicationPreference.findMany({ where: { ...optedOut, ...samePhone }, select }) : [];

    const own = new Set(here.map((p) => p.leadId));
    const phones = new Set([...here, ...there].map((p) => normalizeMobile(p.lead.normalizedMobile ?? "")));
    for (const lead of leads) if (own.has(lead.id) || (lead.phone && phones.has(lead.phone))) result.add(lead.id);
  }
  return result;
}
