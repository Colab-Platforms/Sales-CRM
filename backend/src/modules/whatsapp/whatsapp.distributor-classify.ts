import { Prisma } from "../../../generated/prisma/client.js";
import type { DbClient } from "@/lib/leadScope.js";
import { DISTRIBUTOR_INTERESTED_PAYLOAD } from "./whatsapp.distributor-constants.js";

// Distributor conversations are flagged (WhatsAppConversation.distributorSince) when the distributor taps "Yes, I'm Interested". Taps made BEFORE that flag existed left their conversation unflagged, so it
// still sits in the common Inbox. This finds those (evidence: a follow-up run, or a stored button reply with the distributor payload) and flags them, using the time of the first tap.
// It only ever sets distributorSince on a conversation where it is still empty - nothing else is read or changed, and nothing is classified from a template merely having been sent.

export interface TappedConversation {
  leadId: string;
  leadNumber: string;
  tappedAt: Date;
}

export async function findTappedUnclassified(db: DbClient): Promise<TappedConversation[]> {
  const rows = await db.$queryRaw<{ lead_id: string; lead_number: string; tapped_at: Date }[]>(Prisma.sql`
    SELECT l.id AS lead_id, l.lead_number, min(x.at) AS tapped_at
    FROM (
      SELECT lead_id, min(created_at) AS at FROM whatsapp_followup_runs GROUP BY lead_id
      UNION ALL
      SELECT lead_id, min(created_at) AS at FROM whatsapp_messages WHERE direction = 'INBOUND' AND lead_id IS NOT NULL AND interactive ->> 'payload' = ${DISTRIBUTOR_INTERESTED_PAYLOAD} GROUP BY lead_id
    ) x
    JOIN leads l ON l.id = x.lead_id
    JOIN whatsapp_conversations c ON c.lead_id = l.id
    WHERE c.distributor_since IS NULL
    GROUP BY l.id, l.lead_number
    ORDER BY tapped_at`);
  return rows.map((r) => ({ leadId: r.lead_id, leadNumber: r.lead_number, tappedAt: r.tapped_at }));
}

/** Flags every conversation findTappedUnclassified() returns. Safe to repeat: a flagged conversation is never touched again. Returns how many were flagged. */
export async function classifyTappedConversations(db: DbClient): Promise<number> {
  let flagged = 0;
  for (const c of await findTappedUnclassified(db)) {
    const { count } = await db.whatsAppConversation.updateMany({ where: { leadId: c.leadId, distributorSince: null }, data: { distributorSince: c.tappedAt } });
    flagged += count;
  }
  return flagged;
}
