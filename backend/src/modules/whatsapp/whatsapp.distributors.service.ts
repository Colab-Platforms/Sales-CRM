import { Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "@/lib/prisma.js";
import type { DbClient } from "@/lib/leadScope.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { fullName } from "../orders/orders.filters.js";
import { canViewAllWhatsAppConversations } from "./whatsapp.history.filters.js";
import type { ConversationSummary } from "./whatsapp.history.types.js";

// WhatsApp -> Lead Distributors: the conversations of leads that were messaged through the All Leads bulk template send (WhatsAppConversation.distributorSince). It is a different VIEW of the same
// conversations and messages the Inbox already shows - opening one, replying, marking it read and the 24-hour window all go through the existing conversation endpoints - so nothing is copied.
// Readable by every role that already reads the company-wide Inbox (Admin, Manager, Telecaller), not only the lead's owner.

export interface DistributorConversationSummary extends ConversationSummary {
  distributorSince: string;
  assignedManager: { id: string; name: string } | null;
  salesperson: { id: string; name: string } | null;
  segments: string[];
}

export interface DistributorListResult {
  items: DistributorConversationSummary[];
  pagination: { page: number; pageSize: number; totalItems: number; totalPages: number };
}

export class WhatsAppDistributorService {
  constructor(private readonly db: DbClient = prisma) {}

  async listConversations(user: AuthUser, query: { page: number; pageSize: number; search?: string }): Promise<DistributorListResult> {
    if (!canViewAllWhatsAppConversations(user.role)) throw new ApiError("You do not have access to distributor conversations", STATUS_CODES.FORBIDDEN);

    const term = query.search?.trim();
    const like = term ? `%${term.replace(/[\\%_]/g, "\\$&")}%` : null;
    const searchSql = like ? Prisma.sql`AND (l.first_name ILIKE ${like} OR l.last_name ILIKE ${like} OR l.mobile ILIKE ${like} OR l.normalized_mobile ILIKE ${like} OR l.lead_number ILIKE ${like})` : Prisma.empty;

    const [{ n }] = await this.db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM whatsapp_conversations c JOIN leads l ON l.id = c.lead_id
      WHERE c.distributor_since IS NOT NULL AND l.working_status <> 'DEACTIVATED' ${searchSql}`;
    const totalItems = Number(n);

    // Newest activity first, by the conversation's latest message (a conversation flagged but with no message yet sorts by when it was flagged).
    const page = await this.db.$queryRaw<{ lead_id: string; message_id: string | null }[]>`
      SELECT c.lead_id, m.id AS message_id
      FROM whatsapp_conversations c
      JOIN leads l ON l.id = c.lead_id
      LEFT JOIN LATERAL (SELECT id, created_at FROM whatsapp_messages WHERE lead_id = c.lead_id ORDER BY created_at DESC, id DESC LIMIT 1) m ON true
      WHERE c.distributor_since IS NOT NULL AND l.working_status <> 'DEACTIVATED' ${searchSql}
      ORDER BY COALESCE(m.created_at, c.distributor_since) DESC, c.lead_id
      LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`;

    const leadIds = page.map((p) => p.lead_id);
    const messageIds = page.map((p) => p.message_id).filter((id): id is string => !!id);
    const [leads, messages, conversations] = await Promise.all([
      this.db.lead.findMany({
        where: { id: { in: leadIds } },
        select: { id: true, leadNumber: true, firstName: true, lastName: true, mobile: true, normalizedMobile: true, owner: { select: { id: true, name: true } }, assignedManager: { select: { id: true, name: true } }, segments: { select: { segment: { select: { name: true } } } } },
      }),
      this.db.whatsAppMessage.findMany({ where: { id: { in: messageIds } }, select: { id: true, leadId: true, direction: true, messageType: true, status: true, body: true, templateName: true, sentAt: true, receivedAt: true, createdAt: true } }),
      this.db.whatsAppConversation.findMany({ where: { leadId: { in: leadIds } }, select: { leadId: true, mode: true, orderState: true, lastReadAt: true, distributorSince: true, assignedTo: { select: { id: true, name: true } } } }),
    ]);
    // Unread = inbound messages after the conversation's lastReadAt (same definition as the Inbox); computed per lead from the page's conversations.
    const unreadCounts = new Map<string, number>();
    await Promise.all(
      conversations.map(async (c) => {
        const count = await this.db.whatsAppMessage.count({ where: { leadId: c.leadId, direction: "INBOUND", createdAt: { gt: c.lastReadAt ?? new Date(0) } } });
        unreadCounts.set(c.leadId, count);
      }),
    );

    const leadById = new Map(leads.map((l) => [l.id, l]));
    const messageById = new Map(messages.map((m) => [m.id, m]));
    const conversationByLead = new Map(conversations.map((c) => [c.leadId, c]));

    const items: DistributorConversationSummary[] = [];
    for (const row of page) {
      const lead = leadById.get(row.lead_id);
      const conversation = conversationByLead.get(row.lead_id);
      if (!lead || !conversation) continue;
      const m = row.message_id ? messageById.get(row.message_id) : undefined;
      items.push({
        leadId: lead.id,
        leadNumber: lead.leadNumber,
        name: fullName(lead.firstName, lead.lastName),
        mobile: lead.mobile ?? lead.normalizedMobile,
        lastMessage: m
          ? { id: m.id, direction: m.direction, messageType: m.messageType, status: m.status, body: m.body, templateName: m.templateName, at: (m.direction === "OUTBOUND" ? m.sentAt : m.receivedAt) ?? m.createdAt }
          : { id: "", direction: "OUTBOUND", messageType: "TEMPLATE", status: "QUEUED", body: null, templateName: null, at: conversation.distributorSince ?? new Date() },
        awaitingReply: m?.direction === "INBOUND",
        mode: conversation.mode,
        assignedTo: conversation.assignedTo,
        orderState: conversation.orderState,
        unreadCount: unreadCounts.get(lead.id) ?? 0,
        archived: false,
        distributorSince: (conversation.distributorSince ?? new Date()).toISOString(),
        assignedManager: lead.assignedManager,
        salesperson: lead.owner,
        segments: lead.segments.map((s) => s.segment.name),
      });
    }
    return { items, pagination: { page: query.page, pageSize: query.pageSize, totalItems, totalPages: Math.ceil(totalItems / query.pageSize) } };
  }
}

export default WhatsAppDistributorService;
