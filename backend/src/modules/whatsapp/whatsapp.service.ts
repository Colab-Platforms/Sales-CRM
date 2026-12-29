import { prisma } from "@/lib/prisma.js";
import { getLeadScope, type DbClient } from "@/lib/leadScope.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { ApiError } from "@/utils/apiError.js";
import { logger } from "@/utils/logger.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { ActivitySource, ActivityType } from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { scopedLeadWhere } from "../customers/customers.filters.js";
import { fullName } from "../orders/orders.filters.js";
import { resolveWhatsAppConfig } from "./whatsapp.config.js";
import { getWhatsAppProvider } from "./whatsapp.factory.js";
import { WhatsAppSendError } from "./whatsapp.provider.js";
import { WhatsAppMediaError, type FetchedMedia } from "./whatsapp.meta.provider.js";
import { getMetaWhatsAppProvider } from "./whatsapp.meta.factory.js";
import { QR_MEDIA_NAME, renderStoredPaymentQr, resolvePaymentQrMessages } from "./whatsapp.payment-qr.js";
import { contentDisposition, describeMedia, loadMediaDescriptors, mediaActivityMetadata, recoverMediaFromWebhook, safeFilename, servedContentType, type InboundMedia } from "./whatsapp.media.js";
import { applyReportDeliveryStatus } from "../report-automation/report-automation.status.js";
import { applyCustomerMessageStatus } from "../report-automation/report-automation.customer-message.service.js";
import type { NormalizedIncomingMessage, NormalizedStatusUpdate, WhatsAppDeliveryStatus, WhatsAppProvider, WhatsAppProviderId } from "./whatsapp.provider.js";
import { legacyMatchCandidates, matchSenderToLead, threadOf } from "./whatsapp.matching.js";
import { normalizeMobile } from "@/lib/leadIdentity.js";
import LeadService from "../lead/lead.service.js";
import WhatsAppConversationService from "./whatsapp.conversation.service.js";
import WhatsAppMessagingService from "./whatsapp.messaging.service.js";
import { WhatsAppFollowupService, captureDemoDetails, isDistributorInterest, recordDistributorInterest, recordQuickReplySelection } from "./whatsapp.followup.service.js";
import { matchQuickReplyFlow } from "./whatsapp.quickreply-flows.js";
import WhatsAppOrderConversationService from "./whatsapp.order-conversation.service.js";
import { isAiAdoption, runInWorkspace } from "../workspace/workspace.context.js";
import { buildConversationWhere, buildMessageWhere, mapMessageHistoryItem, scopedMessageWhere, whatsAppReadScope, canViewAllWhatsAppConversations } from "./whatsapp.history.filters.js";
import type { ConversationListResult, ConversationSummary, ListConversationsQuery, ListMessagesQuery, UnmatchedConversation, WhatsAppMessageHistoryItem, WhatsAppMessageListResult } from "./whatsapp.history.types.js";
import type { CustomerWhatsAppStatus, SendWhatsAppMessageInput, WhatsAppMessageSummary, WhatsAppStatusResult } from "./whatsapp.types.js";

// E7.4: a read-only, richer view (customer/template/order/sender resolved to names, not just ids)
// of the same whatsapp_messages table MESSAGE_SELECT above already reads - one nested-select query,
// no N+1, same convention as audit.service.ts's AUDIT_SELECT.
const HISTORY_SELECT = {
  id: true,
  provider: true,
  direction: true,
  messageType: true,
  status: true,
  providerMessageId: true,
  replyToProviderMessageId: true,
  interactive: true,
  body: true,
  errorMessage: true,
  errorCode: true,
  createdAt: true,
  sentAt: true,
  deliveredAt: true,
  readAt: true,
  failedAt: true,
  receivedAt: true,
  lead: { select: { id: true, leadNumber: true, firstName: true, lastName: true } },
  template: { select: { id: true, name: true } },
  order: { select: { id: true, orderNumber: true, externalNumber: true } },
  sentBy: { select: { id: true, name: true } },
} satisfies Prisma.WhatsAppMessageSelect;

const MESSAGE_SELECT = {
  id: true,
  provider: true,
  direction: true,
  messageType: true,
  status: true,
  providerMessageId: true,
  templateName: true,
  templateId: true,
  orderId: true,
  body: true,
  errorMessage: true,
  createdAt: true,
  sentAt: true,
  deliveredAt: true,
  readAt: true,
  failedAt: true,
  receivedAt: true,
} satisfies Prisma.WhatsAppMessageSelect;

function mapMessage(row: Prisma.WhatsAppMessageGetPayload<{ select: typeof MESSAGE_SELECT }>): WhatsAppMessageSummary {
  return { ...row };
}

// Delivery-status rank so a late/duplicate event can never move a message backwards (e.g. a
// re-delivered "delivered" event arriving after we already recorded "read").
const STATUS_RANK: Record<WhatsAppDeliveryStatus, number> = { SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4 };
const currentRank = (status: string): number => (status in STATUS_RANK ? STATUS_RANK[status as WhatsAppDeliveryStatus] : 0);

const ACTIVITY_BY_STATUS: Partial<Record<WhatsAppDeliveryStatus, { type: ActivityType; title: string }>> = {
  DELIVERED: { type: ActivityType.WHATSAPP_DELIVERED, title: "WhatsApp message delivered" },
  READ: { type: ActivityType.WHATSAPP_READ, title: "WhatsApp message read" },
  FAILED: { type: ActivityType.WHATSAPP_FAILED, title: "WhatsApp message failed" },
};

const REFERENCE_TYPE = "WhatsAppMessage";
const MAX_LEGACY_RECOVERIES_PER_PAGE = 10;

class WhatsAppService {
  // getProvider is injectable so tests can exercise send/persist logic against a fake provider
  // without real credentials or network calls - the provider adapters themselves (HTTP calls,
  // signature verification, payload parsing) are unit-tested directly in whatsapp.test.ts.
  private readonly leadService: LeadService;
  private readonly conversationService: WhatsAppConversationService;
  private readonly orderConversationService: WhatsAppOrderConversationService;

  constructor(
    private readonly db: DbClient = prisma,
    private readonly getProvider: () => WhatsAppProvider | null = getWhatsAppProvider,
    // Injectable so tests download media from a fake - never the real Graph API.
    private readonly getMediaSource: (db: DbClient) => Promise<{ fetchMedia(mediaId: string): Promise<FetchedMedia> } | null> = getMetaWhatsAppProvider,
    // A recipient of the Daily Team Report writing in releases the report that was held back for the closed 24-hour window. Injectable so tests never send anything.
    private readonly reportReply: (phone: string, replyToProviderMessageId?: string | null, inbound?: { id?: string | null; at?: Date }) => Promise<{ handled: boolean; reason: string; runId?: string; reportDate?: string; recipientsReleased?: number }> = async (phone, replyToProviderMessageId, inbound) => {
      const { default: ReportAutomationService } = await import("../report-automation/report-automation.service.js");
      return new ReportAutomationService(this.db).sendPendingOnReply(phone, replyToProviderMessageId, inbound);
    },
    // Sends the distributor follow-up template after the "Yes, I'm Interested" tap. Injectable so tests use a fake Meta provider and never send anything.
    private readonly followupMessaging: () => WhatsAppMessagingService = () => new WhatsAppMessagingService(this.db),
  ) {
    this.leadService = new LeadService();
    this.conversationService = new WhatsAppConversationService(this.db);
    this.orderConversationService = new WhatsAppOrderConversationService(this.db);
  }

  getStatus(): WhatsAppStatusResult {
    const result = resolveWhatsAppConfig();
    return result.ok ? { configured: true, provider: result.config.kind } : { configured: false, provider: result.provider, problems: result.problems };
  }

  async sendTemplateMessage(user: AuthUser, input: SendWhatsAppMessageInput): Promise<WhatsAppMessageSummary> {
    const leadScope = await getLeadScope(user, this.db);
    const lead = await this.db.lead.findFirst({
      where: scopedLeadWhere(input.leadId, leadScope),
      select: { id: true, firstName: true, lastName: true, mobile: true, normalizedMobile: true },
    });
    if (!lead) throw new ApiError("Customer not found", STATUS_CODES.NOT_FOUND);
    if (!lead.normalizedMobile) throw new ApiError("This customer has no valid WhatsApp/mobile number on file", STATUS_CODES.BAD_REQUEST);

    const provider = this.getProvider();
    if (!provider) throw new ApiError("WhatsApp is not configured", STATUS_CODES.SERVICE_UNAVAILABLE);

    const contactName = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || undefined;
    let result;
    try {
      result = await provider.sendTemplateMessage({ to: lead.normalizedMobile, templateName: input.templateName, params: input.params, contactName });
    } catch (error) {
      if (error instanceof WhatsAppSendError) throw new ApiError(error.message, STATUS_CODES.BAD_REQUEST);
      throw error;
    }

    const row = await this.db.whatsAppMessage.create({
      data: {
        provider: provider.id,
        providerMessageId: result.providerMessageId,
        direction: "OUTBOUND",
        messageType: "TEMPLATE",
        status: result.providerMessageId ? "SENT" : "QUEUED",
        leadId: lead.id,
        toNumber: lead.normalizedMobile,
        normalizedContact: lead.normalizedMobile,
        templateName: input.templateName,
        sentById: user.id,
        sentAt: new Date(),
      },
      select: MESSAGE_SELECT,
    });

    await this.db.activity.create({
      data: {
        leadId: lead.id,
        actorId: user.id,
        actorRole: user.role,
        type: ActivityType.WHATSAPP_MESSAGE_SENT,
        referenceType: REFERENCE_TYPE,
        referenceId: row.id,
        source: ActivitySource.USER,
        title: "WhatsApp template sent",
        description: input.templateName,
      },
    });

    return mapMessage(row);
  }

  async getCustomerWhatsAppStatus(user: AuthUser, leadId: string): Promise<CustomerWhatsAppStatus> {
    const leadScope = await getLeadScope(user, this.db);
    const lead = await this.db.lead.findFirst({ where: scopedLeadWhere(leadId, leadScope), select: { id: true } });
    if (!lead) throw new ApiError("Customer not found", STATUS_CODES.NOT_FOUND);

    const [totalMessages, last] = await Promise.all([
      this.db.whatsAppMessage.count({ where: { leadId } }),
      this.db.whatsAppMessage.findFirst({ where: { leadId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: MESSAGE_SELECT }),
    ]);

    return { leadId, totalMessages, lastMessage: last ? mapMessage(last) : null };
  }

  // ---- E7.4: read-only message history/conversation view. Never calls the provider, never
  // mutates a message's status, never writes an Activity - purely a different way to read the same
  // rows E7.1/E7.3 already wrote. ----

  async listMessages(user: AuthUser, query: ListMessagesQuery): Promise<WhatsAppMessageListResult> {
    const leadScope = whatsAppReadScope(user.role, await getLeadScope(user, this.db));

    // A leadId filter for a customer outside the caller's scope must not silently return someone
    // else's messages under a scope-widened query - fail the same way a direct customer lookup
    // would (out-of-scope looks like empty, not an error, consistent with 404-not-403 elsewhere).
    if (query.leadId && Object.keys(leadScope).length > 0) {
      const lead = await this.db.lead.findFirst({ where: scopedLeadWhere(query.leadId, leadScope), select: { id: true } });
      if (!lead) return { items: [], pagination: { page: query.page, pageSize: query.pageSize, totalItems: 0, totalPages: 0 } };
    }

    // One customer = one thread: for the roles that read every conversation, a lead's history also includes the messages sitting on another lead with the same phone number.
    const thread = query.leadId && canViewAllWhatsAppConversations(user.role) ? await threadOf(this.db, query.leadId) : undefined;
    const where = buildMessageWhere(query, leadScope, user.id, thread);
    const [totalItems, rows] = await Promise.all([
      this.db.whatsAppMessage.count({ where }),
      this.db.whatsAppMessage.findMany({
        where,
        select: HISTORY_SELECT,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);

    // Starred is per-viewer (WhatsAppMessageUserState), so it's a separate small lookup rather than
    // a field HISTORY_SELECT could carry for an unparametrized static select - same "overlay a second,
    // targeted query onto an already-fetched page" idiom orders.live.service.ts's CRM join already uses.
    const starredIds = rows.length > 0
      ? new Set((await this.db.whatsAppMessageUserState.findMany({ where: { userId: user.id, messageId: { in: rows.map((r) => r.id) }, starred: true }, select: { messageId: true } })).map((s) => s.messageId))
      : new Set<string>();

    return {
      items: await this.attachMedia(rows.map((row) => mapMessageHistoryItem(row, starredIds.has(row.id)))),
      pagination: { page: query.page, pageSize: query.pageSize, totalItems, totalPages: Math.ceil(totalItems / query.pageSize) },
    };
  }

  /** Adds the media descriptor to the inbound files of a page - one extra query for the whole page, none when it has no files. */
  private async attachMedia(items: WhatsAppMessageHistoryItem[]): Promise<WhatsAppMessageHistoryItem[]> {
    await this.attachOutboundQrMedia(items);
    const files = items.filter((i) => i.direction === "INBOUND" && i.messageType === "MEDIA");
    if (files.length === 0) return items;
    const found = await loadMediaDescriptors(this.db, files.map((i) => ({ id: i.id, leadId: i.customer?.leadId ?? null })), REFERENCE_TYPE);
    // A file received before its details were stored on the message (an older server version handled the webhook) still has them in its raw webhook delivery: recover them, a few per page,
    // so those files get a preview too instead of "details not recorded". Read-only - nothing is written.
    const legacy = files.filter((i) => !found.has(i.id) && i.provider === "META" && i.providerMessageId).slice(0, MAX_LEGACY_RECOVERIES_PER_PAGE);
    const recovered = await Promise.all(legacy.map((i) => recoverMediaFromWebhook(this.db, i.providerMessageId!, new Date(i.receivedAt ?? i.createdAt)).catch(() => null)));
    legacy.forEach((i, n) => { if (recovered[n]) found.set(i.id, recovered[n]!); });
    for (const item of files) item.media = describeMedia(found.get(item.id) ?? null);
    return items;
  }

  /** The payment QR images the CRM itself sent get a media descriptor too (the browser then loads them from the same authenticated media route as a customer's file). */
  private async attachOutboundQrMedia(items: WhatsAppMessageHistoryItem[]): Promise<void> {
    const candidates = items.filter((i) => i.direction === "OUTBOUND" && i.messageType === "MEDIA");
    if (candidates.length === 0) return;
    const found = await resolvePaymentQrMessages(this.db, candidates.map((i) => i.id));
    for (const item of candidates) {
      const qr = found.get(item.id);
      if (qr) item.media = { kind: "image", mimeType: "image/png", filename: QR_MEDIA_NAME(qr.orderNumber) };
    }
  }

  /**
   * The bytes of an inbound file, fetched from the provider now (its URL expires and needs the access token, so the browser can never be handed it). Same access rule as reading the message:
   * a user only gets media from conversations they may read. The answer carries a content type from a fixed allow-list - never the one the file claims.
   */
  async getInboundMedia(user: AuthUser, id: string): Promise<{ buffer: Buffer; contentType: string; contentDisposition: string }> {
    const leadScope = whatsAppReadScope(user.role, await getLeadScope(user, this.db));
    const row = await this.db.whatsAppMessage.findFirst({
      where: scopedMessageWhere(id, leadScope),
      select: { id: true, direction: true, messageType: true, provider: true, providerMessageId: true, leadId: true, receivedAt: true, createdAt: true },
    });
    if (!row) throw new ApiError("Message not found", STATUS_CODES.NOT_FOUND);
    // A payment QR the CRM sent: drawn again from the payment's stored link (no Meta download, no token) - the same card that went out.
    if (row.direction === "OUTBOUND" && row.messageType === "MEDIA") {
      const qr = (await resolvePaymentQrMessages(this.db, [row.id])).get(row.id);
      const image = qr ? await renderStoredPaymentQr(this.db, qr.paymentId) : null;
      if (!image) throw new ApiError("This message has no file", STATUS_CODES.NOT_FOUND);
      return { buffer: image.png, contentType: "image/png", contentDisposition: contentDisposition(true, QR_MEDIA_NAME(image.orderNumber)) };
    }
    if (row.direction !== "INBOUND" || row.messageType !== "MEDIA") throw new ApiError("This message has no file", STATUS_CODES.NOT_FOUND);
    if (row.provider !== "META") throw new ApiError("Files can only be shown for WhatsApp Cloud API messages", STATUS_CODES.NOT_FOUND);

    let media: InboundMedia | null = (await loadMediaDescriptors(this.db, [row], REFERENCE_TYPE)).get(row.id) ?? null;
    // A file received before its details were stored: its raw webhook delivery still holds them.
    if (!media && row.providerMessageId) media = await recoverMediaFromWebhook(this.db, row.providerMessageId, row.receivedAt ?? row.createdAt);
    if (!media) throw new ApiError("The details needed to show this file were not recorded, so it cannot be displayed here.", STATUS_CODES.NOT_FOUND);

    const source = await this.getMediaSource(this.db);
    if (!source) throw new ApiError("WhatsApp is not configured, so the file cannot be loaded.", STATUS_CODES.SERVICE_UNAVAILABLE);

    let fetched: FetchedMedia;
    try {
      fetched = await source.fetchMedia(media.providerMediaId);
    } catch (error) {
      if (error instanceof WhatsAppMediaError) {
        if (error.kind === "NOT_FOUND") throw new ApiError("This file is no longer available from WhatsApp (it may have expired).", STATUS_CODES.NOT_FOUND);
        if (error.kind === "TOO_LARGE") throw new ApiError("This file is too large to display here.", 413);
        throw new ApiError("Could not download the file from WhatsApp. Try again in a moment.", 502);
      }
      logger.error("WhatsApp media download failed unexpectedly", error instanceof Error ? error.message : String(error));
      throw new ApiError("Could not download the file from WhatsApp. Try again in a moment.", 502);
    }

    const served = servedContentType(fetched.mimeType ?? media.mimeType);
    const name = safeFilename(media.filename, `${media.kind}-${row.id.slice(0, 8)}`);
    return { buffer: fetched.buffer, contentType: served.contentType, contentDisposition: contentDisposition(served.inline, name) };
  }

  async getMessage(user: AuthUser, id: string): Promise<WhatsAppMessageHistoryItem> {
    const leadScope = whatsAppReadScope(user.role, await getLeadScope(user, this.db));
    const row = await this.db.whatsAppMessage.findFirst({ where: scopedMessageWhere(id, leadScope), select: HISTORY_SELECT });
    if (!row) throw new ApiError("Message not found", STATUS_CODES.NOT_FOUND);
    const state = await this.db.whatsAppMessageUserState.findUnique({ where: { messageId_userId: { messageId: id, userId: user.id } }, select: { starred: true } });
    return (await this.attachMedia([mapMessageHistoryItem(row, state?.starred ?? false)]))[0]!;
  }

  // Starred messages for the current user, optionally scoped to one conversation - the same
  // "Starred messages" idea WhatsApp itself has, built on the same WhatsAppMessageUserState rows
  // setStarred() above writes. RBAC: a message whose lead has since left this user's scope (a
  // reassignment, say) is excluded, the same as every other lead-scoped read.
  async listStarredMessages(user: AuthUser, leadId?: string): Promise<WhatsAppMessageHistoryItem[]> {
    const leadScope = whatsAppReadScope(user.role, await getLeadScope(user, this.db));
    const states = await this.db.whatsAppMessageUserState.findMany({
      where: {
        userId: user.id,
        starred: true,
        message: { AND: [leadId ? { leadId } : {}, Object.keys(leadScope).length > 0 ? { lead: leadScope } : {}] },
      },
      select: { message: { select: HISTORY_SELECT } },
      orderBy: { updatedAt: "desc" },
    });
    return this.attachMedia(states.map((s) => mapMessageHistoryItem(s.message, true)));
  }

  // Central WhatsApp Inbox's conversation list: one row per Lead, carrying only their latest
  // message - built entirely on the same whatsapp_messages table and lead-scope RBAC as
  // listMessages/getMessage above, never a second data source. Prisma has no native "latest row per
  // group" query, so this reduces a bounded recent window in memory rather than reaching for raw
  // SQL - correct and simple at this CRM's real message volume; the window (not the whole table) is
  // what's paginated, a known, documented limit rather than a silent one.
  async listConversations(user: AuthUser, query: ListConversationsQuery): Promise<ConversationListResult> {
    const leadScope = whatsAppReadScope(user.role, await getLeadScope(user, this.db));
    const where = buildConversationWhere(leadScope, query.search);

    const RECENT_WINDOW = 500;
    const recentArgs = {
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        leadId: true,
        createdAt: true,
        lead: { select: { id: true, leadNumber: true, firstName: true, lastName: true, mobile: true, normalizedMobile: true } },
      },
    } satisfies Prisma.WhatsAppMessageFindManyArgs;
    let recent = await this.db.whatsAppMessage.findMany({ where, take: RECENT_WINDOW, ...recentArgs });
    // AI Adoption keeps its bulk-sent chats in this list, and one bulk send is larger than the window: without this, everyone who replied before or during the send would drop out of the Inbox.
    const repliedAt = isAiAdoption() ? await this.lastReplies(where, RECENT_WINDOW) : new Map<string, number>();
    if (repliedAt.size > 0 && recent.length === RECENT_WINDOW) {
      const replied = await this.db.whatsAppMessage.findMany({ where: { AND: [where, { leadId: { in: [...repliedAt.keys()] } }] }, distinct: ["leadId"], ...recentArgs });
      recent = [...recent, ...replied].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    }

    const byLead = new Map<string, (typeof recent)[number]>();
    for (const m of recent) {
      if (!m.leadId || byLead.has(m.leadId)) continue;
      byLead.set(m.leadId, m);
    }
    const perLead = [...byLead.values()]; // already newest-first, since `recent` was fetched newest-first and only the first occurrence per lead is kept

    // ONE row per customer phone. The same phone can exist on more than one lead (an import, a webhook or a manual entry created a duplicate); the Inbox used to show a row per lead.
    // Rows are grouped on the canonical phone only (never on a name), the newest message represents the group, and the other leads' ids are kept to sum the unread count.
    const groups = new Map<string, { rep: (typeof perLead)[number]; leadIds: string[] }>();
    for (const m of perLead) {
      const key = normalizeMobile(m.lead!.normalizedMobile ?? m.lead!.mobile ?? "") ?? `lead:${m.leadId}`;
      const group = groups.get(key);
      if (group) group.leadIds.push(m.leadId!);
      else groups.set(key, { rep: m, leadIds: [m.leadId!] });
    }

    // Messages stored with NO lead (an inbound that predates lead creation). They are never re-attached in the database; they are shown by EXACT phone: under the conversation of the
    // leads that have this phone, or - when no lead has it at all - in a read-only "unmatched" list, so they are never silently hidden. Only for the roles that read every conversation.
    const unmatched: UnmatchedConversation[] = [];
    const searchDigits = query.search ? query.search.replace(/\D/g, "") : null;
    if (canViewAllWhatsAppConversations(user.role) && (!query.search || searchDigits)) {
      const leadless = await this.db.whatsAppMessage.findMany({
        where: { leadId: null, ...(searchDigits ? { normalizedContact: { contains: searchDigits } } : {}) },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 200,
        select: { id: true, leadId: true, createdAt: true, normalizedContact: true, fromNumber: true, toNumber: true },
      });
      const byContact = new Map<string, typeof leadless>();
      for (const m of leadless) {
        const key = normalizeMobile(m.normalizedContact ?? m.fromNumber ?? m.toNumber ?? "");
        if (key) (byContact.get(key) ?? byContact.set(key, []).get(key)!).push(m);
      }
      // One lookup for every phone that no listed conversation has (oldest lead first, as before).
      const missing = [...byContact.keys()].filter((key) => !groups.has(key));
      const phoneLeads =
        missing.length === 0
          ? []
          : await this.db.lead.findMany({
              where: { normalizedMobile: { in: [...new Set(missing.flatMap((key) => legacyMatchCandidates(key)))] }, workingStatus: { not: "DEACTIVATED" } },
              orderBy: { createdAt: "asc" },
              select: { id: true, leadNumber: true, firstName: true, lastName: true, mobile: true, normalizedMobile: true },
            });
      const unmatchedNewest: { phone: string; messageCount: number; id: string }[] = [];
      for (const [key, msgs] of byContact) {
        const newest = msgs[0]!;
        const group = groups.get(key);
        if (group) {
          if (newest.createdAt > group.rep.createdAt) group.rep = { ...group.rep, ...newest, leadId: group.rep.leadId, lead: group.rep.lead };
          continue;
        }
        const candidates = new Set<string>(legacyMatchCandidates(key));
        const lead = phoneLeads.find((l) => l.normalizedMobile !== null && candidates.has(l.normalizedMobile));
        if (lead) groups.set(key, { rep: { ...newest, leadId: lead.id, lead }, leadIds: [lead.id] });
        else unmatchedNewest.push({ phone: key, messageCount: msgs.length, id: newest.id });
      }
      const texts = await this.messageTexts(unmatchedNewest.map((u) => u.id));
      for (const u of unmatchedNewest) {
        const m = texts.get(u.id);
        if (m) unmatched.push({ phone: u.phone, messageCount: u.messageCount, lastMessage: { id: m.id, direction: m.direction, body: m.body, at: m.receivedAt ?? m.createdAt } });
      }
    }
    // Distributor conversations live under Lead Distributors only: a customer whose conversation is flagged (bulk-sent distributor outreach, or a tap on "Yes, I'm Interested") is not an Inbox or Archived row.
    const groupedLeadIds = [...new Set([...groups.values()].flatMap((g) => g.leadIds))];
    if (groupedLeadIds.length > 0) {
      const flagged = new Set((await this.db.whatsAppConversation.findMany({ where: { leadId: { in: groupedLeadIds }, distributorSince: { not: null } }, select: { leadId: true } })).map((c) => c.leadId));
      if (flagged.size > 0) for (const [key, g] of groups) if (g.leadIds.some((id) => flagged.has(id))) groups.delete(key);
    }
    // Newest message first. AI Adoption (repliedAt is empty on the main side): chats where the customer has replied come first, the newest reply on top, so they are not buried under a bulk send.
    const deduped = [...groups.values()]
      .map(({ rep, leadIds }) => ({ rep, reply: Math.max(0, ...leadIds.map((id) => repliedAt.get(id) ?? 0)) }))
      .sort((a, b) => b.reply - a.reply || b.rep.createdAt.getTime() - a.rep.createdAt.getTime())
      .map(({ rep }) => rep);
    const memberLeadIds = new Map([...groups.values()].map((g) => [g.rep.leadId!, g.leadIds]));

    // Archived conversations are hidden from the normal inbox (default/archived=false) - or, with
    // ?archived=true, ONLY archived ones are shown. See WhatsAppConversationService.archivedLeadIds
    // for why this is a derived check, not a stored column: no schema change, and a new message
    // arriving after an archive automatically un-archives it for free.
    const lastMessageAtByLead = new Map(deduped.map((m) => [m.leadId!, m.createdAt]));
    const archivedLeadIds = await this.conversationService.archivedLeadIds([...lastMessageAtByLead.keys()], lastMessageAtByLead);
    const showArchived = query.archived === true;
    const conversations = deduped.filter((m) => archivedLeadIds.has(m.leadId!) === showArchived);

    const totalItems = conversations.length;
    const page = conversations.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);

    // WhatsAppConversation rows for this page only (bounded to pageSize, cheap) - a lead with
    // messages predating this feature (or whose conversation row hasn't been created yet) simply
    // gets the HUMAN/DISCOVERY/unassigned defaults below, same defaults getOrCreateConversation itself uses.
    const leadIds = page.map((m) => m.leadId!);
    const allMemberIds = [...new Set(leadIds.flatMap((id) => memberLeadIds.get(id) ?? [id]))];
    const conversationRows = await this.db.whatsAppConversation.findMany({
      where: { leadId: { in: allMemberIds } },
      select: { leadId: true, mode: true, orderState: true, lastReadAt: true, assignedTo: { select: { id: true, name: true } } },
    });
    const conversationByLead = new Map(conversationRows.map((c) => [c.leadId, c]));
    const unreadGroups =
      allMemberIds.length === 0
        ? []
        : await this.db.whatsAppMessage.groupBy({
            by: ["leadId"],
            where: { direction: "INBOUND", OR: allMemberIds.map((leadId) => ({ leadId, createdAt: { gt: conversationByLead.get(leadId)?.lastReadAt ?? new Date(0) } })) },
            _count: { _all: true },
          });
    const unreadByMember = new Map(unreadGroups.map((g) => [g.leadId!, g._count._all]));
    const unreadByLead = new Map(leadIds.map((leadId) => [leadId, (memberLeadIds.get(leadId) ?? [leadId]).reduce((sum, id) => sum + (unreadByMember.get(id) ?? 0), 0)]));
    const pageTexts = await this.messageTexts(page.map((m) => m.id));

    const items: ConversationSummary[] = page.map((row) => {
      const m = { ...pageTexts.get(row.id)!, leadId: row.leadId, lead: row.lead };
      const conversation = conversationByLead.get(m.leadId!);
      return {
        leadId: m.lead!.id,
        leadNumber: m.lead!.leadNumber,
        name: fullName(m.lead!.firstName, m.lead!.lastName),
        mobile: m.lead!.mobile ?? m.lead!.normalizedMobile,
        lastMessage: {
          id: m.id,
          direction: m.direction,
          messageType: m.messageType,
          status: m.status,
          body: m.body,
          templateName: m.templateName,
          at: (m.direction === "OUTBOUND" ? m.sentAt : m.receivedAt) ?? m.createdAt,
        },
        awaitingReply: m.direction === "INBOUND",
        mode: conversation?.mode ?? "HUMAN",
        assignedTo: conversation?.assignedTo ?? null,
        orderState: conversation?.orderState ?? "DISCOVERY",
        unreadCount: unreadByLead.get(m.leadId!) ?? 0,
        archived: archivedLeadIds.has(m.leadId!),
      };
    });

    return { items, pagination: { page: query.page, pageSize: query.pageSize, totalItems, totalPages: Math.ceil(totalItems / query.pageSize) }, ...(unmatched.length > 0 && query.page === 1 ? { unmatched } : {}) };
  }

  /** When each of the `take` customers who wrote most recently last wrote, by lead id. */
  private async lastReplies(where: Prisma.WhatsAppMessageWhereInput, take: number): Promise<Map<string, number>> {
    const replied = await this.db.whatsAppMessage.groupBy({ by: ["leadId"], where: { AND: [where, { direction: "INBOUND", leadId: { not: null } }] }, _max: { createdAt: true }, orderBy: { _max: { createdAt: "desc" } }, take });
    return new Map(replied.map((r) => [r.leadId!, r._max.createdAt!.getTime()]));
  }

  /** The displayable fields of just these messages, so the list never reads the text of the whole window. */
  private async messageTexts(ids: string[]) {
    const rows = ids.length === 0 ? [] : await this.db.whatsAppMessage.findMany({ where: { id: { in: ids } }, select: { id: true, direction: true, messageType: true, status: true, body: true, templateName: true, createdAt: true, sentAt: true, receivedAt: true } });
    return new Map(rows.map((r) => [r.id, r]));
  }

  // ---- Webhook-driven persistence (called from whatsapp.webhook.processor.ts). ----

  async recordInboundMessage(provider: WhatsAppProviderId, message: NormalizedIncomingMessage): Promise<void> {
    // Idempotent: a repeat delivery of the same provider message id does nothing new - checked
    // before any lead-matching/creation or AI work, so a retried webhook can never double-process.
    const existing = await this.db.whatsAppMessage.findUnique({ where: { provider_providerMessageId: { provider, providerMessageId: message.providerMessageId } } });
    if (existing) return;

    const normalizedContact = normalizeMobile(message.from);

    // Bug fix (race condition): lead-matching, lead-creation, and conversation-creation used to run
    // as separate, unguarded "check, then act" steps against `this.db` directly. Two inbound
    // messages from the SAME brand-new number arriving close together (two separate webhook
    // deliveries, each independently scheduled via its own setImmediate in
    // whatsapp.webhook.routes.ts - never serialized against each other) could each see "no existing
    // lead" and each create one, splitting the conversation in two - the same symptom the
    // normalizedMobile-format fix in whatsapp.matching.ts addresses, but from a timing angle instead
    // of a data-format one. Wrapping match -> create-if-needed -> conversation get-or-create in one
    // transaction, serialized per phone number by a Postgres advisory lock (session-scoped, released
    // automatically when the transaction ends - no schema change, no new table), makes this atomic:
    // a second concurrent call for the same number simply waits, then finds the lead/conversation the
    // first call just committed, instead of racing it.
    const result = await this.db.$transaction(async (tx) => {
      if (normalizedContact) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${normalizedContact})::bigint)`;
      }

      let { leadId } = await matchSenderToLead(message.from, { db: tx });

      // Unmatched sender: create the CRM contact, same "Source-attributed lead" pattern Meta/Shopify
      // already use (leadService.createLeadFromSource), never a bespoke lead-creation path.
      if (!leadId && normalizedContact) {
        let source = await tx.source.findFirst({ where: { type: "WHATSAPP" }, select: { id: true } });
        if (!source) source = await tx.source.create({ data: { name: "WhatsApp Inbound", type: "WHATSAPP", status: "ACTIVE" }, select: { id: true } });
        const lead = await this.leadService.createLeadFromSource(source.id, { firstName: message.from, mobile: message.from }, "Lead created from WhatsApp Inbox", tx);
        leadId = lead.id;
        // Align this lead's normalizedMobile with the form matchSenderToLead actually queries by
        // (leadIdentity.ts's, same scheme shopify.persist.ts already uses), so the next message from
        // this number takes the fast matched path instead of re-running createLeadFromSource's dedup.
        if (lead.normalizedMobile !== normalizedContact) {
          await tx.lead.update({ where: { id: leadId }, data: { normalizedMobile: normalizedContact } });
        }
      }

      const row = await tx.whatsAppMessage.create({
        data: {
          provider,
          providerMessageId: message.providerMessageId,
          direction: "INBOUND",
          messageType: message.messageType,
          status: "RECEIVED",
          leadId,
          fromNumber: message.from,
          toNumber: message.to,
          normalizedContact,
          // The text the customer typed with a file (its caption) is the message body; a plain file has none.
          body: (message.text ?? message.media?.caption ?? message.interactive?.text)?.slice(0, 4000) ?? null,
          // The button the customer tapped (its label and payload), as Meta sent it.
          ...(message.interactive ? { interactive: { kind: message.interactive.kind, text: message.interactive.text, payload: message.interactive.payload } } : {}),
          receivedAt: message.timestamp,
          // Real provider-reported reply reference only (Meta's context.id) - null for the large
          // majority of inbound messages, which is expected, not missing data.
          replyToProviderMessageId: message.replyToProviderMessageId ?? null,
        },
        select: { id: true },
      });

      if (!leadId) return { leadId: null, conversation: null, followupRunId: null }; // No phone number at all to match or create from (rare, malformed sender).

      await tx.activity.create({
        data: {
          leadId,
          source: ActivitySource.WHATSAPP_WEBHOOK,
          type: ActivityType.WHATSAPP_MESSAGE_RECEIVED,
          referenceType: REFERENCE_TYPE,
          referenceId: row.id,
          title: "WhatsApp message received",
          description: (message.text ?? message.media?.caption ?? message.interactive?.text ?? (message.media ? `${message.media.kind[0]!.toUpperCase()}${message.media.kind.slice(1)} received` : null))?.slice(0, 4000) ?? null,
          // The file's details (media id, type, name, checksum) - written in this same transaction, so a repeat delivery skips both. The bytes are never stored.
          ...(message.media ? { metadata: mediaActivityMetadata(message.media) } : {}),
        },
      });

      // The existing conversation for this lead is reused whenever one exists - getOrCreateConversation
      // only ever creates one on a lead's genuinely first message. Scoped to `tx` (not `this.db`) so it
      // shares the same advisory lock/transaction as the match-or-create step above.
      const conversation = await new WhatsAppConversationService(tx).getOrCreateConversation(leadId, provider);

      // The distributor tapped "Yes, I'm Interested": record it as CRM activity and queue the information follow-up, in this same transaction (so a repeated delivery, dropped above, can never queue a second).
      let followupRunId: string | null = null;
      // Main CRM only: AI Adoption sends no automatic replies (neither the distributor flow nor the digital growth offer).
      if (provider === "META" && message.interactive && !isAiAdoption()) {
        const replied = message.replyToProviderMessageId ? await tx.whatsAppMessage.findFirst({ where: { provider, providerMessageId: message.replyToProviderMessageId }, select: { templateName: true } }) : null;
        if (isDistributorInterest(message.interactive, replied?.templateName)) followupRunId = await recordDistributorInterest(tx, { leadId, messageId: row.id, text: message.interactive.text });
        else {
          // A button of the digital growth offer ("Register to Confirm" / "Book a Free Demo"): at most one flow matches, so one tap queues one confirmation.
          const flow = matchQuickReplyFlow(message.interactive, replied?.templateName);
          if (flow) followupRunId = await recordQuickReplySelection(tx, { leadId, messageId: row.id, flow, text: message.interactive.text });
        }
      }
      // The customer's name-and-number reply to the free demo confirmation is saved against the lead.
      if (provider === "META" && message.messageType === "TEXT" && message.text) await captureDemoDetails(tx, { leadId, messageId: row.id, text: message.text, at: message.timestamp });
      return { leadId, conversation, followupRunId };
    });

    // A normal text message from the Meta number: if the sender is a Daily Team Report recipient with a held-back report, send it now (see ReportAutomationService.sendPendingOnReply).
    // Runs after the message is committed (so the 24-hour window is open), AFTER the duplicate check above (a repeated webhook delivery never reaches this line), and never blocks or fails the webhook.
    if (provider === "META" && message.messageType === "TEXT") this.releaseHeldReport(message.from, message.replyToProviderMessageId ?? null, { id: message.providerMessageId, at: message.timestamp });

    // Runs after the commit, in the background (never delays or fails the webhook). If the process stops before it finishes, the durable run is resumed by the follow-up sweeper.
    if (result.followupRunId) {
      const runId = result.followupRunId;
      const work: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
        .then(() => new WhatsAppFollowupService(this.db, this.followupMessaging()).processRun(runId))
        .then(() => undefined)
        .catch((error) => logger.error("Distributor follow-up processing failed", error instanceof Error ? error.message : String(error)))
        .finally(() => void pendingBackgroundWork.delete(work));
      pendingBackgroundWork.add(work);
    }

    if (!result.leadId || !result.conversation) return;
    if (result.conversation.mode === "AI") {
      // Fire-and-forget, same setImmediate pattern whatsapp.webhook.routes.ts already uses for
      // processing - keeps the webhook's own 200-ack timing unaffected by an AI call's latency.
      const { leadId, conversation } = result;
      setImmediate(() => {
        void this.orderConversationService
          .processInboundForAi({ leadId, messageText: message.text ?? "", conversation: { provider: conversation.provider, assignedToId: conversation.assignedToId, orderState: conversation.orderState, orderDraft: conversation.orderDraft as any } })
          .catch((error) => logger.error("WhatsApp AI order-taking processing failed", error instanceof Error ? error.message : error));
      });
    }
  }

  private releaseHeldReport(from: string, replyToProviderMessageId: string | null, inbound: { id: string; at: Date }): void {
    const masked = from.length > 4 ? `${"*".repeat(from.length - 4)}${from.slice(-4)}` : "****";
    const work: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => runInWorkspace("main", () => this.reportReply(from, replyToProviderMessageId, inbound))) // reports live in the main CRM, whichever side the reply was saved on
      .then((o) => {
        if (o.handled) logger.info(`Daily Team Report released on reply from ${masked}: run ${o.runId} for ${o.reportDate} to ${o.recipientsReleased ?? 1} recipient(s)`);
      })
      .catch((error) => logger.error(`Daily Team Report reply handling failed for ${masked}`, error instanceof Error ? error.message : String(error)))
      .finally(() => void pendingBackgroundWork.delete(work));
    pendingBackgroundWork.add(work);
  }

  /** Resolves when every report-on-reply started so far has finished (for tests and graceful shutdown). */
  async idle(): Promise<void> {
    await drainWhatsAppBackgroundWork();
  }

  async recordStatusUpdate(provider: WhatsAppProviderId, update: NormalizedStatusUpdate): Promise<void> {
    // A daily-report message is not a customer message (no WhatsAppMessage row): its recipient's delivery status is tracked separately. No-op unless the id belongs to a report message.
    await applyReportDeliveryStatus(this.db, provider, update).catch((error) => logger.error("Report delivery status could not be applied", error instanceof Error ? error.message : String(error)));
    // Same for a Customer Message (a manual template send from the Report Automation page): its recipient row is matched by Meta's own message id.
    await applyCustomerMessageStatus(this.db, provider, update).catch((error) => logger.error("Customer message status could not be applied", error instanceof Error ? error.message : String(error)));
    const existing = await this.db.whatsAppMessage.findUnique({
      where: { provider_providerMessageId: { provider, providerMessageId: update.providerMessageId } },
      select: { id: true, status: true, leadId: true, sentAt: true, deliveredAt: true, readAt: true, failedAt: true },
    });
    // A status event for a message the CRM never recorded sending is not fabricated into a new row.
    if (!existing) return;

    const timestampField = { SENT: "sentAt", DELIVERED: "deliveredAt", READ: "readAt", FAILED: "failedAt" } as const;
    const field = timestampField[update.status];
    const isAdvance = currentRank(update.status) > currentRank(existing.status);

    // A same-or-lower-rank event (stale, duplicate, or arriving out of order - e.g. a delayed
    // DELIVERED webhook after READ already landed) must never move status backwards or re-fire an
    // activity. It can still carry real information about *when* its own milestone happened, so that
    // one timestamp is backfilled if - and only if - nothing was ever recorded for it; an
    // already-known timestamp is never overwritten by a later duplicate.
    if (!isAdvance && existing[field] != null) return;

    const row = await this.db.whatsAppMessage.update({
      where: { id: existing.id },
      data: {
        ...(isAdvance ? { status: update.status, errorCode: update.errorCode ?? undefined, errorMessage: update.errorMessage ?? undefined } : {}),
        [field]: update.timestamp,
      },
      select: { id: true },
    });

    if (!isAdvance || !existing.leadId) return;
    const meta = ACTIVITY_BY_STATUS[update.status];
    if (!meta) return; // SENT is the initial state, not its own audit event
    await this.db.activity.create({
      data: {
        leadId: existing.leadId,
        source: ActivitySource.WHATSAPP_WEBHOOK,
        type: meta.type,
        referenceType: REFERENCE_TYPE,
        referenceId: row.id,
        title: meta.title,
        description: update.status === "FAILED" ? (update.errorMessage ?? null) : null,
      },
    });
  }
}

/** Background work started by an inbound message (the report released by a recipient's reply). Shared by every WhatsAppService instance so shutdown can wait for all of it. */
const pendingBackgroundWork = new Set<Promise<void>>();

/** Resolves when all background WhatsApp work started so far has finished, including work started while waiting. Never rejects. */
export async function drainWhatsAppBackgroundWork(): Promise<void> {
  while (pendingBackgroundWork.size > 0) await Promise.allSettled([...pendingBackgroundWork]);
}

export default WhatsAppService;
