import { prisma } from "@/lib/prisma.js";
import { getLeadScope, getOrderFlowScope, type DbClient } from "@/lib/leadScope.js";
import { scopedLeadWhere } from "../customers/customers.filters.js";
import { canViewAllWhatsAppConversations } from "./whatsapp.history.filters.js";
import { siblingLeadIds } from "./whatsapp.matching.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { ActivitySource, ActivityType, Role } from "../../../generated/prisma/enums.js";
import type { ConversationMode, Prisma, WhatsAppProviderName } from "../../../generated/prisma/client.js";
import type { AssignConversationInput, ConversationDetail, OrderDraft } from "./whatsapp.conversation.types.js";

const REFERENCE_TYPE = "WhatsAppConversation";

// Conversation delete/archive: WhatsAppConversation has no archivedAt/deletedAt column (schema
// changes are out of scope), so "archived" is DERIVED, never stored as a boolean - the safest existing
// mechanism available: the generic ActivityType.STATUS_CHANGE row (see enums.prisma's own comment: it
// exists as the catch-all for exactly this kind of event) marks the moment of archiving/restoring, and
// a conversation counts as archived only while no message (either direction) has arrived since. That
// makes "a new inbound message un-archives the conversation" fall out for free, with no extra code and
// no schema change: the new message is simply newer than the archive marker.
export const ARCHIVE_TITLE = "WhatsApp conversation archived";
export const RESTORE_TITLE = "WhatsApp conversation restored";
const ARCHIVE_TITLES = [ARCHIVE_TITLE, RESTORE_TITLE];

const CONVERSATION_SELECT = {
  id: true,
  leadId: true,
  provider: true,
  mode: true,
  assignedToId: true,
  assignedTo: { select: { id: true, name: true } },
  lastReadAt: true,
  orderState: true,
  orderDraft: true,
  aiSuggestedReply: true,
  lastAiHandoffReason: true,
  createdOrderId: true,
} satisfies Prisma.WhatsAppConversationSelect;

type ConversationRow = Prisma.WhatsAppConversationGetPayload<{ select: typeof CONVERSATION_SELECT }>;

class WhatsAppConversationService {
  constructor(private readonly db: DbClient = prisma) {}

  /** System-triggered, no RBAC - called from whatsapp.service.ts's recordInboundMessage for every
   *  inbound message. Creates the row (default mode HUMAN) on the first message from a lead, or
   *  just refreshes `provider` on every later one (a lead can message from a different number/BSP
   *  over time - the conversation stays the same, one per lead). */
  async getOrCreateConversation(leadId: string, provider: WhatsAppProviderName): Promise<ConversationRow> {
    const existing = await this.db.whatsAppConversation.findUnique({ where: { leadId }, select: CONVERSATION_SELECT });
    if (existing) {
      if (existing.provider === provider) return existing;
      return this.db.whatsAppConversation.update({ where: { leadId }, data: { provider }, select: CONVERSATION_SELECT });
    }
    return this.db.whatsAppConversation.create({ data: { leadId, provider }, select: CONVERSATION_SELECT });
  }

  /** A caller may act on a conversation when the lead is within their normal lead-scope (ADMIN/
   *  MANAGER-team/owning-SALESPERSON, same rule every other WhatsApp/lead route already uses) OR
   *  they are this specific conversation's assignee - a conversation can be assigned to someone
   *  handling WhatsApp for a customer they don't own outright. */
  private async assertAccess(user: AuthUser, leadId: string, conversation: { assignedToId: string | null }): Promise<void> {
    if (conversation.assignedToId === user.id) return;
    const leadScope = await getLeadScope(user, this.db);
    const lead = await this.db.lead.findFirst({ where: scopedLeadWhere(leadId, leadScope), select: { id: true } });
    if (!lead) throw new ApiError("Conversation not found", STATUS_CODES.NOT_FOUND);
  }

  private async getRowOrThrow(leadId: string): Promise<ConversationRow> {
    const row = await this.db.whatsAppConversation.findUnique({ where: { leadId }, select: CONVERSATION_SELECT });
    if (!row) throw new ApiError("Conversation not found", STATUS_CODES.NOT_FOUND);
    return row;
  }

  /** Bulk (one query for many leads): the leadIds among `leadIds` that are currently archived. */
  async archivedLeadIds(leadIds: string[], lastMessageAtByLead: Map<string, Date>): Promise<Set<string>> {
    if (leadIds.length === 0) return new Set();
    const events = await this.db.activity.findMany({
      where: { leadId: { in: leadIds }, referenceType: REFERENCE_TYPE, type: ActivityType.STATUS_CHANGE, title: { in: ARCHIVE_TITLES } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { leadId: true, title: true, createdAt: true },
    });
    const latestByLead = new Map<string, { title: string | null; createdAt: Date }>();
    for (const e of events) {
      if (!e.leadId || latestByLead.has(e.leadId)) continue; // first hit per lead, since events are newest-first
      latestByLead.set(e.leadId, e);
    }
    const archived = new Set<string>();
    for (const [leadId, latest] of latestByLead) {
      if (latest.title !== ARCHIVE_TITLE) continue;
      const lastMessageAt = lastMessageAtByLead.get(leadId);
      if (lastMessageAt && lastMessageAt > latest.createdAt) continue; // a message arrived after archiving - restored
      archived.add(leadId);
    }
    return archived;
  }

  private async isArchived(leadId: string): Promise<boolean> {
    const [lastMessage, latest] = await Promise.all([
      this.db.whatsAppMessage.findFirst({ where: { leadId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { createdAt: true } }),
      this.db.activity.findFirst({ where: { leadId, referenceType: REFERENCE_TYPE, type: ActivityType.STATUS_CHANGE, title: { in: ARCHIVE_TITLES } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { title: true, createdAt: true } }),
    ]);
    if (!latest || latest.title !== ARCHIVE_TITLE) return false;
    if (lastMessage && lastMessage.createdAt > latest.createdAt) return false;
    return true;
  }

  /** Idempotent: archiving an already-archived conversation (or restoring an already-active one) is a
   *  no-op that still succeeds, and never writes a second marker. */
  async archiveConversation(user: AuthUser, leadId: string): Promise<{ archived: boolean }> {
    const row = await this.getRowOrThrow(leadId);
    await this.assertAccess(user, leadId, row);
    if (await this.isArchived(leadId)) return { archived: true };
    await this.db.activity.create({
      data: { leadId, actorId: user.id, actorRole: user.role, type: ActivityType.STATUS_CHANGE, referenceType: REFERENCE_TYPE, referenceId: row.id, source: ActivitySource.USER, title: ARCHIVE_TITLE, description: "The customer, orders and payment records were not affected." },
    });
    return { archived: true };
  }

  async unarchiveConversation(user: AuthUser, leadId: string): Promise<{ archived: boolean }> {
    const row = await this.getRowOrThrow(leadId);
    await this.assertAccess(user, leadId, row);
    if (!(await this.isArchived(leadId))) return { archived: false };
    await this.db.activity.create({
      data: { leadId, actorId: user.id, actorRole: user.role, type: ActivityType.STATUS_CHANGE, referenceType: REFERENCE_TYPE, referenceId: row.id, source: ActivitySource.USER, title: RESTORE_TITLE },
    });
    return { archived: false };
  }

  private async toDetail(row: ConversationRow): Promise<ConversationDetail> {
    const [unreadCount, archived] = await Promise.all([
      this.db.whatsAppMessage.count({ where: { leadId: row.leadId, direction: "INBOUND", createdAt: { gt: row.lastReadAt ?? new Date(0) } } }),
      this.isArchived(row.leadId),
    ]);
    return {
      leadId: row.leadId,
      provider: row.provider,
      mode: row.mode,
      assignedTo: row.assignedTo,
      orderState: row.orderState,
      orderDraft: (row.orderDraft as unknown as OrderDraft) ?? null,
      aiSuggestedReply: row.aiSuggestedReply,
      lastAiHandoffReason: row.lastAiHandoffReason,
      createdOrderId: row.createdOrderId,
      unreadCount,
      archived,
    };
  }

  /**
   * READ-ONLY view of a conversation (what opening it in the Inbox shows): every ADMIN, MANAGER and SALESPERSON may open any conversation, whichever team owns the lead.
   * getConversationDetail below stays the SCOPED check that actions (order-draft confirm, ...) rely on, so seeing a conversation never grants an action on it.
   */
  async viewConversationDetail(user: AuthUser, leadId: string): Promise<ConversationDetail> {
    // A lead can have messages but no conversation row yet (history that predates the conversation model, or an outbound-only thread). That is still a conversation that must open: answer
    // with the defaults a new row would get (human handling, nobody assigned) WITHOUT writing anything, as long as the lead really exists.
    const existing = await this.db.whatsAppConversation.findUnique({ where: { leadId }, select: CONVERSATION_SELECT });
    if (!existing && !(await this.db.lead.findUnique({ where: { id: leadId }, select: { id: true } }))) throw new ApiError("Conversation not found", STATUS_CODES.NOT_FOUND);
    const row: ConversationRow = existing ?? { id: "", leadId, provider: "META", mode: "HUMAN", assignedToId: null, assignedTo: null, lastReadAt: null, orderState: "DISCOVERY", orderDraft: null, aiSuggestedReply: null, lastAiHandoffReason: null, createdOrderId: null };
    if (!canViewAllWhatsAppConversations(user.role)) await this.assertAccess(user, leadId, row);
    const detail = await this.toDetail(row);
    // The contact the conversation is with, so the Inbox can render its header without the (team-scoped) Customer 360 lookup. Name and phone only - the same the list already shows.
    const lead = await this.db.lead.findUnique({ where: { id: leadId }, select: { firstName: true, lastName: true, mobile: true, normalizedMobile: true, leadNumber: true } });
    if (lead) detail.contact = { name: [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || (lead.mobile ?? lead.normalizedMobile ?? "Unknown"), mobile: lead.mobile ?? lead.normalizedMobile, leadNumber: lead.leadNumber };
    // Whether THIS user may create an order from this chat, decided on the server (never inferred from an optional lookup in the browser). Independent of WhatsApp consent and of the payment-options request.
    Object.assign(detail, await this.orderEligibility(user, leadId, lead?.normalizedMobile ?? null));
    detail.followup = await this.latestFollowup(leadId);
    // One customer = one thread: unread covers every lead that shares this phone, and opening the conversation clears them together (see markRead).
    if (canViewAllWhatsAppConversations(user.role)) {
      const ids = await siblingLeadIds(this.db, leadId);
      if (ids.length > 1) {
        const rows = await this.db.whatsAppConversation.findMany({ where: { leadId: { in: ids } }, select: { leadId: true, lastReadAt: true } });
        const counts = await Promise.all(ids.map((id) => this.db.whatsAppMessage.count({ where: { leadId: id, direction: "INBOUND", createdAt: { gt: rows.find((r) => r.leadId === id)?.lastReadAt ?? new Date(0) } } })));
        detail.unreadCount = counts.reduce((a, b) => a + b, 0);
      }
    }
    return detail;
  }

  /**
   * Create Order from a chat. The Inbox shows ONE row per customer phone, represented by the newest message's lead - but the same phone can sit on several leads. The order is created under the lead this
   * user is actually entitled to among the leads that share the phone (the chat's own lead first; otherwise one they own or whose chat is assigned to them), never under a lead they cannot work and never
   * as a new customer. Needs a usable phone number. Independent of WhatsApp consent and of the payment-options request.
   */
  private async orderEligibility(user: AuthUser, leadId: string, normalizedMobile: string | null): Promise<{ canCreateOrder: boolean; createOrderBlockedReason: string | null; orderLead: { id: string; name: string } | null }> {
    if (!normalizedMobile) return { canCreateOrder: false, createOrderBlockedReason: "This customer has no valid phone number. Add one on the customer record, then try again.", orderLead: null };
    const scope = await getOrderFlowScope(user, this.db);
    const siblings = await siblingLeadIds(this.db, leadId); // same canonical phone only, the chat's own lead included
    const entitled = await this.db.lead.findMany({
      where: Object.keys(scope).length === 0 ? { id: { in: siblings } } : { AND: [{ id: { in: siblings } }, scope] },
      select: { id: true, firstName: true, lastName: true, ownerId: true, createdAt: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    // The chat's own lead if allowed; else a lead the user owns; else the oldest allowed one - deterministic, so a retry never picks a different customer record.
    const pick = entitled.find((l) => l.id === leadId) ?? entitled.find((l) => l.ownerId === user.id) ?? entitled[0];
    if (pick) return { canCreateOrder: true, createOrderBlockedReason: null, orderLead: { id: pick.id, name: [pick.firstName, pick.lastName].filter(Boolean).join(" ").trim() || "Customer" } };
    return { canCreateOrder: false, createOrderBlockedReason: "This customer belongs to another team member and has no WhatsApp conversation, so you cannot create an order for them here. Ask a manager or admin to assign the customer to you.", orderLead: null };
  }

  async getConversationDetail(user: AuthUser, leadId: string): Promise<ConversationDetail> {
    const row = await this.getRowOrThrow(leadId);
    await this.assertAccess(user, leadId, row);
    return { ...(await this.toDetail(row)), followup: await this.latestFollowup(leadId) };
  }

  /** The latest distributor follow-up run of this lead, so the Inbox can say why an information message was not sent. Used by BOTH detail readers (the HTTP route calls viewConversationDetail). */
  private async latestFollowup(leadId: string): Promise<ConversationDetail["followup"]> {
    const run = await this.db.whatsAppFollowupRun.findFirst({ where: { leadId }, orderBy: { createdAt: "desc" }, select: { status: true, reason: true, templateName: true, createdAt: true } });
    return run ? { status: run.status as NonNullable<ConversationDetail["followup"]>["status"], reason: run.reason, templateName: run.templateName, at: run.createdAt } : null;
  }

  // Opening a conversation marks it read (the unread count is per conversation), so anyone who may VIEW it may mark it read.
  async markRead(user: AuthUser, leadId: string): Promise<void> {
    // The conversation row is created on first read for a lead that has messages but no row yet, so opening such a conversation can be marked read too.
    const row = canViewAllWhatsAppConversations(user.role) && (await this.db.lead.findUnique({ where: { id: leadId }, select: { id: true } })) ? ((await this.db.whatsAppConversation.findUnique({ where: { leadId }, select: CONVERSATION_SELECT })) ?? (await this.db.whatsAppConversation.create({ data: { leadId, provider: "META" }, select: CONVERSATION_SELECT }))) : await this.getRowOrThrow(leadId);
    if (!canViewAllWhatsAppConversations(user.role)) await this.assertAccess(user, leadId, row);
    const ids = canViewAllWhatsAppConversations(user.role) ? await siblingLeadIds(this.db, leadId) : [leadId];
    // a duplicate lead of the same phone may have inbound messages but no conversation row yet; give it one so its unread count clears with the thread
    await this.db.whatsAppConversation.createMany({ data: ids.filter((id) => id !== leadId).map((id) => ({ leadId: id, provider: "META" as const })), skipDuplicates: true });
    await this.db.whatsAppConversation.updateMany({ where: { leadId: { in: ids } }, data: { lastReadAt: new Date() } });
  }

  async assignConversation(user: AuthUser, leadId: string, input: AssignConversationInput): Promise<ConversationDetail> {
    const row = await this.getRowOrThrow(leadId);
    // Reassigning is an ADMIN/MANAGER action (deciding who owns a queue item); a SALESPERSON may
    // only claim an unassigned conversation they can already see, never hand it to someone else.
    if (user.role === Role.SALESPERSON) {
      if (row.assignedToId) throw new ApiError("Only an admin or manager can reassign a conversation", STATUS_CODES.FORBIDDEN);
      if (input.userId !== user.id) throw new ApiError("A salesperson can only assign a conversation to themselves", STATUS_CODES.FORBIDDEN);
      await this.assertAccess(user, leadId, row);
    }
    const updated = await this.db.whatsAppConversation.update({ where: { leadId }, data: { assignedToId: input.userId }, select: CONVERSATION_SELECT });
    await this.db.activity.create({
      data: { leadId, actorId: user.id, actorRole: user.role, type: ActivityType.CONVERSATION_ASSIGNED, referenceType: REFERENCE_TYPE, referenceId: row.id, source: ActivitySource.USER, title: "WhatsApp conversation assigned" },
    });
    return this.toDetail(updated);
  }

  /** Explicit, human-triggered handoff (the "handoff" route). Internal AI-initiated handoffs (low
   *  confidence, AI-call failure) go through setModeInternal below instead, with source SYSTEM. */
  async handoffToHuman(user: AuthUser, leadId: string): Promise<ConversationDetail> {
    const row = await this.getRowOrThrow(leadId);
    await this.assertAccess(user, leadId, row);
    const updated = await this.db.whatsAppConversation.update({ where: { leadId }, data: { mode: "HUMAN", lastAiHandoffReason: null }, select: CONVERSATION_SELECT });
    await this.db.activity.create({
      data: { leadId, actorId: user.id, actorRole: user.role, type: ActivityType.CONVERSATION_AI_HANDOFF, referenceType: REFERENCE_TYPE, referenceId: row.id, source: ActivitySource.USER, title: "WhatsApp conversation handed off to a human" },
    });
    return this.toDetail(updated);
  }

  async returnToAi(user: AuthUser, leadId: string): Promise<ConversationDetail> {
    const row = await this.getRowOrThrow(leadId);
    await this.assertAccess(user, leadId, row);
    if (!row.assignedToId) throw new ApiError("Assign this conversation to a salesperson before enabling AI mode - the AI acts on their behalf when it creates an order", STATUS_CODES.BAD_REQUEST);
    const updated = await this.db.whatsAppConversation.update({ where: { leadId }, data: { mode: "AI" }, select: CONVERSATION_SELECT });
    await this.db.activity.create({
      data: { leadId, actorId: user.id, actorRole: user.role, type: ActivityType.CONVERSATION_HUMAN_HANDBACK, referenceType: REFERENCE_TYPE, referenceId: row.id, source: ActivitySource.USER, title: "WhatsApp conversation returned to AI" },
    });
    return this.toDetail(updated);
  }

  /** System-triggered mode change (AI handing off to a human on its own - low confidence, explicit
   *  "talk to a human", unsupported request, or an AI-call failure). No RBAC - called only from
   *  whatsapp.order-conversation.service.ts, never reachable from a route. */
  async setModeInternal(leadId: string, mode: ConversationMode, reason: string | null): Promise<void> {
    const row = await this.db.whatsAppConversation.findUnique({ where: { leadId }, select: { id: true } });
    if (!row) return;
    await this.db.whatsAppConversation.update({ where: { leadId }, data: { mode, lastAiHandoffReason: mode === "HUMAN" ? reason : null } });
    await this.db.activity.create({
      data: { leadId, type: ActivityType.CONVERSATION_AI_HANDOFF, referenceType: REFERENCE_TYPE, referenceId: row.id, source: ActivitySource.SYSTEM, title: "AI handed off to a human", description: reason },
    });
  }
}

export default WhatsAppConversationService;
