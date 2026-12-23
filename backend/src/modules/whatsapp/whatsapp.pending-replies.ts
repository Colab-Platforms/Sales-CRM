import { Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "@/lib/prisma.js";
import { getLeadScope, type DbClient } from "@/lib/leadScope.js";
import { normalizeMobile } from "@/lib/leadIdentity.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { canViewAllWhatsAppConversations, whatsAppReadScope } from "./whatsapp.history.filters.js";
import WhatsAppConversationService from "./whatsapp.conversation.service.js";

// The numbers on the Inbox and Lead Distributors tabs: how many CONVERSATIONS are waiting for a staff reply - not how many messages are unread.
//
// A conversation is waiting when its newest customer (inbound) message is newer than the newest message a person sent (outbound with a sender). So:
//   - a new customer message makes it wait, and several messages in a row still count it once;
//   - a person's reply (typed in the Inbox, or a template they sent) clears it;
//   - opening the conversation changes nothing (the read marker is a different thing, used only for the unread dot);
//   - an automatic message (the distributor information follow-up, lifecycle messages, report sends) has no sender and is never a staff reply, so it does not clear the wait.
// Distributor conversations (flagged by distributorSince) are counted on Lead Distributors only, never in the Inbox; archived conversations are not counted in the Inbox.

export interface PendingReplyCounts {
  inbox: number;
  distributors: number;
}

interface Row {
  lead_id: string;
  working_status: string;
  phone: string | null;
  distributor: boolean;
  last_any: Date;
}

export class WhatsAppPendingReplyService {
  constructor(private readonly db: DbClient = prisma) {}

  async counts(user: AuthUser): Promise<PendingReplyCounts> {
    const viewsAll = canViewAllWhatsAppConversations(user.role);

    // One pass over the messages: per lead, is there a customer message with no later staff reply?
    const rows = await this.db.$queryRaw<Row[]>(Prisma.sql`
      SELECT m.lead_id, l.working_status, COALESCE(l.normalized_mobile, l.mobile) AS phone, (c.distributor_since IS NOT NULL) AS distributor, max(m.created_at) AS last_any
      FROM whatsapp_messages m
      JOIN leads l ON l.id = m.lead_id
      LEFT JOIN whatsapp_conversations c ON c.lead_id = m.lead_id
      WHERE m.lead_id IS NOT NULL
      GROUP BY m.lead_id, l.working_status, l.normalized_mobile, l.mobile, c.distributor_since
      HAVING max(m.created_at) FILTER (WHERE m.direction = 'INBOUND') IS NOT NULL
         AND (max(m.created_at) FILTER (WHERE m.direction = 'OUTBOUND' AND m.sent_by_id IS NOT NULL) IS NULL
              OR max(m.created_at) FILTER (WHERE m.direction = 'INBOUND') > max(m.created_at) FILTER (WHERE m.direction = 'OUTBOUND' AND m.sent_by_id IS NOT NULL))`);
    if (rows.length === 0) return { inbox: 0, distributors: 0 };

    // The same visibility the lists apply: the company-wide roles see everything, anyone else only the leads in their scope.
    let visible = rows;
    if (!viewsAll) {
      const scope = whatsAppReadScope(user.role, await getLeadScope(user, this.db));
      const allowed = new Set((await this.db.lead.findMany({ where: { id: { in: rows.map((r) => r.lead_id) }, ...scope }, select: { id: true } })).map((l) => l.id));
      visible = rows.filter((r) => allowed.has(r.lead_id));
    }

    // Lead Distributors: its list is for the company-wide roles only, and hides deactivated leads.
    const distributors = viewsAll ? visible.filter((r) => r.distributor && r.working_status !== "DEACTIVATED").length : 0;

    // Inbox: one row per customer phone (as the list does). A phone that has any distributor lead is a distributor conversation, and archived conversations are not counted.
    const flaggedPhones = new Set(
      (await this.db.$queryRaw<{ phone: string | null }[]>(Prisma.sql`SELECT COALESCE(l.normalized_mobile, l.mobile) AS phone FROM whatsapp_conversations c JOIN leads l ON l.id = c.lead_id WHERE c.distributor_since IS NOT NULL`))
        .map((r) => (r.phone ? normalizeMobile(r.phone) : null))
        .filter((p): p is string => !!p),
    );
    const regular = visible.filter((r) => !r.distributor && !(r.phone && flaggedPhones.has(normalizeMobile(r.phone) ?? "")));
    const archived = await new WhatsAppConversationService(this.db).archivedLeadIds(regular.map((r) => r.lead_id), new Map(regular.map((r) => [r.lead_id, r.last_any])));
    const phones = new Set<string>();
    for (const r of regular) {
      if (archived.has(r.lead_id)) continue;
      phones.add((r.phone && normalizeMobile(r.phone)) || `lead:${r.lead_id}`);
    }
    return { inbox: phones.size, distributors };
  }
}

export default WhatsAppPendingReplyService;
