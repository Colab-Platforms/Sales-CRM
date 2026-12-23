import type { DbClient } from "@/lib/leadScope.js";

// Meta error 131049: "This message was not delivered to maintain healthy ecosystem engagement" - Meta declined a MARKETING template message to this recipient (a per-user marketing limit). It is a definite,
// per-recipient refusal, not a CRM bug and not a rate limit of ours: it is recorded exactly as Meta reported it, never retried straight away, never "fixed" by re-labelling the template as Utility, and
// it never stops the rest of a campaign. The recipient is held back from further MARKETING sends for MARKETING_LIMIT_BLOCK_MS; after that a send is only ever a NEW, explicit one, which passes the
// normal eligibility checks (opt-out, duplicates, this block) again - nothing resends by itself.

export const META_MARKETING_LIMIT_CODE = "131049";
export const MARKETING_LIMIT_LABEL = "Not delivered \u2013 Meta marketing limit";
export const MARKETING_LIMIT_BLOCK_MS = 24 * 60 * 60 * 1000;

export const isMarketingLimitCode = (code: string | number | null | undefined): boolean => code !== null && code !== undefined && String(code) === META_MARKETING_LIMIT_CODE;

/** The error code in a Meta error envelope (`{ error: { code } }`) - what a rejected POST /messages carries in WhatsAppSendError.raw. */
export function metaErrorCode(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const err = (raw as { error?: unknown }).error;
  if (typeof err !== "object" || err === null) return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === "number" || typeof code === "string" ? String(code).slice(0, 100) : null;
}

/** "Not delivered – Meta marketing limit: <Meta's own description>" - the label for people, followed by Meta's exact wording so nothing is lost. */
export function marketingLimitReason(metaDescription: string | null | undefined): string {
  const detail = (metaDescription ?? "").trim();
  return detail ? `${MARKETING_LIMIT_LABEL}: ${detail}` : MARKETING_LIMIT_LABEL;
}

export const isMarketingCategory = (category: string | null | undefined): boolean => (category ?? "").toUpperCase() === "MARKETING";

/** Leads (of `leadIds`) whose latest 131049 failure is still inside the block window. Read from the message log itself, so there is no second copy of the fact to drift. */
export async function marketingBlockedLeadIds(db: DbClient, leadIds: string[], now: Date): Promise<Set<string>> {
  if (leadIds.length === 0) return new Set();
  const since = new Date(now.getTime() - MARKETING_LIMIT_BLOCK_MS);
  const rows = await db.whatsAppMessage.findMany({
    where: { leadId: { in: leadIds }, direction: "OUTBOUND", status: "FAILED", errorCode: META_MARKETING_LIMIT_CODE, failedAt: { gte: since } },
    select: { leadId: true },
    distinct: ["leadId"],
  });
  return new Set(rows.map((r) => r.leadId).filter((id): id is string => id !== null));
}
