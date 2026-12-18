import type { DbClient } from "@/lib/leadScope.js";
import { getLeadScope } from "@/lib/leadScope.js";
import { normalizeMobile } from "@/lib/leadIdentity.js";
import { isShopifySummaryTemplate } from "./report-automation.summary-template.js";
import { COMPANY_FIGURES_ADMIN_ONLY, seesCompanyFigures } from "./report-automation.visibility.js";
import { outOfTeamPhones, recipientRefusal } from "./report-automation.recipient-scope.js";
import { prisma } from "@/lib/prisma.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { logger } from "@/utils/logger.js";
import { Role } from "../../../generated/prisma/enums.js";
import { WhatsAppSendError } from "../whatsapp/whatsapp.provider.js";
import { getMetaWhatsAppProvider } from "../whatsapp/whatsapp.meta.factory.js";
import { isValidRecipient } from "./report-automation.validators.js";
import { parameterNameProblems, uncoveredPlaceholderProblem, uncoveredPlaceholders } from "../whatsapp/whatsapp.template.variables.js";
import { readProviderStructure, staticParts, structureProblems } from "../whatsapp/whatsapp.template.structure.js";
import { fieldsForTemplate, payloadParams, renderMessage, resolveValues, type TemplateField } from "./report-automation.customer-message.template.js";
import { changedParts, readSnapshot, requestHashOf, reviewTokenOf, snapshotOf, type ReviewableTemplate } from "./report-automation.customer-message.review.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { userFacingReason } from "../../utils/publicErrors.js";

// CUSTOMER MESSAGE: a manual template message to selected CRM contacts. It reuses the CRM's Meta Cloud API provider and credentials, the existing template table (create / submit / sync stay in the
// WhatsApp template service), the existing report scheduler tick (runDue is called from it - no second timer) and Meta's status webhook (applyCustomerMessageStatus is called next to the daily report's).
//
// Safety rules:
//   - only an APPROVED META template can be sent, and only exactly as the user reviewed it: the preview's fingerprint must still match at "send", and the stored snapshot (body, variables, header,
//     footer, buttons, language, category) is compared again before EVERY recipient;
//   - a reused request key returns the earlier batch only for the SAME request; a changed one is refused, so edits can never appear to have been sent;
//   - every value is typed by the user - nothing is fetched or calculated;
//   - one send per phone per batch (database unique index) and one claim per recipient (compare-and-set), so repeated ticks, double clicks and two server instances can never send twice;
//   - a timeout is UNCERTAIN, never retried automatically; a definite refusal by Meta is FAILED with Meta's reason;
//   - SENT only means "accepted by WhatsApp": DELIVERED / READ / a late FAILED come ONLY from Meta's webhook callbacks.

export const MAX_CUSTOMER_RECIPIENTS = 100;
export const MIN_SCHEDULE_LEAD_MS = 60_000;
export const MAX_SCHEDULE_AHEAD_MS = 60 * 24 * 60 * 60_000;
export const STALE_SENDING_MS = 5 * 60_000;
/** "Send Now" answers after this long even if some recipients are still being sent (they continue in the background). */
export const SEND_NOW_WAIT_MS = 8_000;
/** A claimed batch whose recipients have not moved for this long is considered abandoned by a dead process and is picked up again. */
export const STALE_BATCH_MS = 2 * 60_000;
/** A scheduled batch picked up later than this after its time (the server was down) is not sent - see runDue. Same grace as the daily report. */
export const CATCH_UP_MS = 3 * 60 * 60_000;
/** Early webhook events that never matched a message are deleted after this. */
export const EVENT_RETENTION_MS = 60 * 60_000;

export interface CustomerSendInput { to: string; templateName: string; languageCode: string; params: string[]; paramNames: string[] }
export type CustomerSender = (input: CustomerSendInput) => Promise<{ providerMessageId: string | null }>;

export interface CustomerMessageDeps {
  db?: DbClient;
  now?: () => Date;
  sender?: CustomerSender;
  /** Lead scope override (tests); defaults to the real role-based scope. */
  leadScope?: (user: AuthUser) => Promise<Record<string, unknown>>;
  /** How long "Send Now" waits for the sending before answering (the rest continues in the background). */
  sendNowWaitMs?: number;
}

export interface CreateBatchInput {
  templateId: string;
  values: Record<string, unknown>;
  leadIds: string[];
  /** People from the sender's OWN daily report list (they need not be CRM leads). */
  reportRecipientIds?: string[];
  /** The sender's OWN private saved recipients (CustomerMessageContact): any number they chose to message, valid only for the Manager who saved it. */
  contactIds?: string[];
  /** ISO date-time; omitted or null = send now. */
  sendAt?: string | null;
  idempotencyKey: string;
  /** The fingerprint the preview returned: proves which version of the template the user reviewed. */
  reviewToken: string;
}

export const TEMPLATE_CHANGED_MESSAGE = "The template changed after your preview, so nothing was sent. Preview it again and check the new version before sending.";
export const REQUEST_CHANGED_MESSAGE = "An earlier send with this request already reached the server. What you changed since then was NOT sent. Check Delivery status, then start a new message if the changed one is still needed.";

const RANK: Record<string, number> = { SENT: 1, DELIVERED: 2, READ: 3 };

const safe = (text: string) => text.replace(/(authorization|bearer|access[_ -]?token|token|secret|password)\s*[:=]?\s*\S+/gi, "[redacted]").replace(/\s+/g, " ").slice(0, 400);

/** The default sender: the CRM's configured Meta Cloud API. A missing configuration is a definite "nothing sent". */
export function createMetaCustomerSender(db: DbClient = prisma): CustomerSender {
  return async (input) => {
    const meta = await getMetaWhatsAppProvider(db);
    if (!meta) throw new WhatsAppSendError("The Meta WhatsApp Cloud API is not configured (Settings -> WhatsApp Config), so nothing was sent.");
    // noRetry: the provider must make exactly ONE attempt. Its default retry after a timeout / 5xx could deliver the message twice, and a Customer Message must never be sent twice.
    const result = await meta.sendTemplateMessage({ to: input.to, templateName: input.templateName, params: input.params, paramNames: input.paramNames, languageCode: input.languageCode, noRetry: true });
    return { providerMessageId: result.providerMessageId };
  };
}

type BatchRow = NonNullable<Awaited<ReturnType<DbClient["customerMessageBatch"]["findFirst"]>>>;
type RecipientRow = NonNullable<Awaited<ReturnType<DbClient["customerMessageRecipient"]["findFirst"]>>>;

const mapRecipient = (r: RecipientRow) => ({ id: r.id, leadId: r.leadId, name: r.name, phone: r.phone, status: r.status, attempts: r.attempts, providerMessageId: r.providerMessageId, error: r.error, queuedAt: r.queuedAt, sentAt: r.sentAt, deliveredAt: r.deliveredAt, readAt: r.readAt, failedAt: r.failedAt, updatedAt: r.updatedAt });
export const mapBatch = (b: BatchRow & { recipients?: RecipientRow[] }) => ({
  id: b.id, status: b.status, templateName: b.templateName, templateLanguage: b.templateLanguage, previewText: b.previewText, values: b.values, scheduledFor: b.scheduledFor, startedAt: b.startedAt, completedAt: b.completedAt, cancelledAt: b.cancelledAt, createdAt: b.createdAt, createdById: b.createdById,
  recipients: (b.recipients ?? []).map(mapRecipient),
});

/** Why an approved template still cannot be sent: a variable name over Meta's limit, a placeholder that would get no input, or a header / button / other part that needs something Customer Message cannot supply.
 *  ONE rule for the list, the preview, Send Now, scheduling and the moment a scheduled message actually goes out. */
function sendProblems(template: { body: string; category: string | null; components: unknown }, fields: TemplateField[]): string[] {
  const names = fields.map((f) => f.name);
  const uncovered = uncoveredPlaceholderProblem(uncoveredPlaceholders(template.body, names));
  return [...parameterNameProblems(names), ...(uncovered ? [uncovered] : []), ...structureProblems(readProviderStructure(template.components), template.category)];
}

/** Re-validated at the moment of sending (a scheduled message may be days old): approved, still sendable, and exactly the template the user reviewed. Returns why nothing may be sent, or null. */
function refusalAtSendTime(template: (ReviewableTemplate & { status: string; provider: string }) | null, storedSnapshot: unknown, values: { name: string }[]): string | null {
  if (!template || template.status !== "APPROVED" || template.provider !== "META") return "The template is no longer approved by Meta, so nothing was sent.";
  const reviewed = readSnapshot(storedSnapshot);
  if (!reviewed) return "There is no record of the template version that was reviewed, so nothing was sent. Create the message again.";
  const changed = changedParts(reviewed, snapshotOf(template));
  if (changed.length > 0) return `The template changed after this message was reviewed (${changed.join(", ")}), so nothing was sent. Preview and create the message again.`;
  const fields = fieldsForTemplate(template);
  if (fields.map((f) => f.name).join("\n") !== values.map((v) => v.name).join("\n")) return "The saved values do not match the template's variables, so nothing was sent. Create the message again.";
  const problems = sendProblems(template, fields);
  return problems.length > 0 ? `Nothing was sent: ${problems.join(" ")}` : null;
}

export class CustomerMessageService {
  private readonly db: DbClient;
  private readonly now: () => Date;
  private readonly sender: CustomerSender;
  private readonly scope: (user: AuthUser) => Promise<Record<string, unknown>>;
  private readonly sendNowWaitMs: number;

  constructor(deps: CustomerMessageDeps = {}) {
    this.db = deps.db ?? prisma;
    this.now = deps.now ?? (() => new Date());
    this.sendNowWaitMs = deps.sendNowWaitMs ?? SEND_NOW_WAIT_MS;
    this.sender = deps.sender ?? createMetaCustomerSender(this.db);
    this.scope = deps.leadScope ?? ((u) => getLeadScope(u, this.db) as Promise<Record<string, unknown>>);
  }

  // ------------------------------------------------------------------------------------------------ templates and contacts

  /** Only APPROVED Meta templates, with the input fields each one needs. Anything else (draft, pending, rejected, disabled) is never offered for sending. */
  async approvedTemplates(user?: Pick<AuthUser, "role">) {
    const all = await this.db.whatsAppTemplate.findMany({ where: { provider: "META", status: "APPROVED" }, orderBy: [{ name: "asc" }, { language: "asc" }], select: { id: true, name: true, language: true, category: true, body: true, variables: true, components: true, lastSyncedAt: true } });
    // The Shopify Orders Summary is built from every order in the company: only an Admin is offered it.
    const rows = user && !seesCompanyFigures(user.role) ? all.filter((t) => !isShopifySummaryTemplate(t)) : all;
    return rows.map((t) => {
      const fields = fieldsForTemplate(t);
      // Approved by Meta, yet unsendable when a variable name is over Meta's limit - listed with the reason, never silently renamed (Meta's own template defines the names).
      const unsupportedPlaceholders = uncoveredPlaceholders(t.body, fields.map((f) => f.name));
      const problems = sendProblems(t, fields);
      const structure = readProviderStructure(t.components);
      return { id: t.id, name: t.name, language: t.language, category: t.category, body: t.body, lastSyncedAt: t.lastSyncedAt, fields, unsupportedPlaceholders, structureProblems: structureProblems(structure, t.category), parts: staticParts(structure), sendProblem: problems.length > 0 ? problems.join(" ") : null };
    });
  }

  /** CRM contacts the user may message: the same lead scope as the Leads page (Admin all, Manager their team). HR and Telecallers cannot use this section at all (route gate). */
  async searchContacts(user: AuthUser, search: string, limit = 25) {
    const scope = await this.scope(user);
    const term = search.trim();
    const digits = term.replace(/\D/g, "");
    const rows = await this.db.lead.findMany({
      where: { AND: [scope as never, { mobile: { not: null } }, ...(term ? [{ OR: [{ firstName: { contains: term, mode: "insensitive" as const } }, { lastName: { contains: term, mode: "insensitive" as const } }, ...(digits.length >= 3 ? [{ mobile: { contains: digits } }] : [])] }] : [])] },
      orderBy: { updatedAt: "desc" },
      take: Math.min(Math.max(limit, 1), 50),
      select: { id: true, firstName: true, lastName: true, mobile: true },
    });
    return rows.flatMap((l) => {
      const phone = normalizeMobile(l.mobile);
      return phone && isValidRecipient(phone) ? [{ id: l.id, name: `${l.firstName} ${l.lastName ?? ""}`.trim(), phone }] : [];
    });
  }

  // ------------------------------------------------------------------------------------------------ preview and create

  private async loadTemplate(templateId: string, user?: Pick<AuthUser, "role">) {
    const t = await this.db.whatsAppTemplate.findUnique({ where: { id: templateId }, select: { id: true, name: true, provider: true, language: true, status: true, body: true, variables: true, category: true, components: true } });
    if (!t) throw new ApiError("Template not found", STATUS_CODES.NOT_FOUND);
    if (t.provider !== "META") throw new ApiError("Only Meta WhatsApp Cloud API templates can be sent from here.", STATUS_CODES.BAD_REQUEST);
    if (user && !seesCompanyFigures(user.role) && isShopifySummaryTemplate(t)) throw new ApiError(COMPANY_FIGURES_ADMIN_ONLY, STATUS_CODES.FORBIDDEN);
    if (t.status !== "APPROVED") throw new ApiError(`This template is ${t.status}, not approved by Meta, so it cannot be sent.`, STATUS_CODES.BAD_REQUEST);
    const problems = sendProblems(t, fieldsForTemplate(t));
    if (problems.length > 0) throw new ApiError(problems.join(" "), STATUS_CODES.BAD_REQUEST);
    return t;
  }

  async preview(templateId: string, given: Record<string, unknown>, user?: Pick<AuthUser, "role">) {
    const t = await this.loadTemplate(templateId, user);
    const fields = fieldsForTemplate(t);
    const r = resolveValues(fields, given);
    return { ok: r.ok, errors: r.errors, text: renderMessage(t.body, r.values), parts: staticParts(readProviderStructure(t.components)), fields, values: r.values, reviewToken: reviewTokenOf(t) };
  }

  private async resolveRecipients(user: AuthUser, leadIds: string[], reportRecipientIds: string[] = [], contactIds: string[] = []) {
    const ids = [...new Set(leadIds)];
    const reportIds = [...new Set(reportRecipientIds)];
    const privateIds = [...new Set(contactIds)];
    if (ids.length + reportIds.length + privateIds.length === 0) throw new ApiError("Select at least one recipient.", STATUS_CODES.BAD_REQUEST);
    if (ids.length + reportIds.length + privateIds.length > MAX_CUSTOMER_RECIPIENTS) throw new ApiError(`At most ${MAX_CUSTOMER_RECIPIENTS} recipients per message.`, STATUS_CODES.BAD_REQUEST);
    const scope = await this.scope(user);
    const leads = await this.db.lead.findMany({ where: { AND: [scope as never, { id: { in: ids } }] }, select: { id: true, firstName: true, lastName: true, mobile: true } });
    if (leads.length !== ids.length) throw new ApiError("Some selected contacts are not available to you.", STATUS_CODES.FORBIDDEN);
    // only the sender's own daily report list is readable (the same rule the report page itself follows)
    const reportRows = reportIds.length > 0 ? await this.db.reportRecipient.findMany({ where: { id: { in: reportIds }, automation: { ownerId: user.id } }, select: { id: true, name: true, phone: true } }) : [];
    if (reportRows.length !== reportIds.length) throw new ApiError("Some selected contacts are not available to you.", STATUS_CODES.FORBIDDEN);
    // A number typed into the daily report list is only a CRM contact's number by coincidence: a Manager may message only their own team's numbers (Admin: any).
    const outside = await recipientRefusal(user, reportRows.map((r) => r.phone), this.db);
    if (outside) throw new ApiError(outside, STATUS_CODES.FORBIDDEN);
    // the sender\'s OWN private recipients: owner-only (someone else\'s id is "not available"), and any valid number is allowed - that is what they are for
    const privateRows = privateIds.length > 0 ? await this.db.customerMessageContact.findMany({ where: { id: { in: privateIds }, ownerId: user.id }, select: { id: true, name: true, phone: true } }) : [];
    if (privateRows.length !== privateIds.length) throw new ApiError("Some selected contacts are not available to you.", STATUS_CODES.FORBIDDEN);
    const byPhone = new Map<string, { leadId: string | null; name: string; phone: string }>();
    const invalid: string[] = [];
    for (const l of leads) {
      const phone = normalizeMobile(l.mobile);
      const name = `${l.firstName} ${l.lastName ?? ""}`.trim();
      if (!phone || !isValidRecipient(phone)) invalid.push(name);
      else if (!byPhone.has(phone)) byPhone.set(phone, { leadId: l.id, name, phone });
    }
    // a number picked both as a CRM contact and from the report list gets ONE message (the CRM contact is kept)
    for (const r of reportRows) {
      const name = r.name?.trim() || r.phone;
      if (!isValidRecipient(r.phone)) invalid.push(name);
      else if (!byPhone.has(r.phone)) byPhone.set(r.phone, { leadId: null, name, phone: r.phone });
    }
    for (const r of privateRows) {
      if (!isValidRecipient(r.phone)) invalid.push(r.name);
      else if (!byPhone.has(r.phone)) byPhone.set(r.phone, { leadId: null, name: r.name, phone: r.phone });
    }
    if (invalid.length > 0) throw new ApiError(`These contacts have no valid WhatsApp number: ${invalid.join(", ")}.`, STATUS_CODES.BAD_REQUEST);
    return [...byPhone.values()];
  }

  /** Creates the batch (idempotent on the client's key) and, for "send now", sends it before returning. */
  async create(user: AuthUser, input: CreateBatchInput) {
    const key = input.idempotencyKey.trim();
    if (key.length < 8 || key.length > 80) throw new ApiError("A request key of 8-80 characters is required.", STATUS_CODES.BAD_REQUEST);
    const requestHash = requestHashOf(input);
    // Looked up BEFORE the template is read: an identical repeat of a request that did arrive returns that batch even if the template has changed since.
    const existing = await this.db.customerMessageBatch.findUnique({ where: { idempotencyKey: key }, include: { recipients: { orderBy: { createdAt: "asc" } } } });
    if (existing) return this.replayOf(user, existing, requestHash);

    const t = await this.loadTemplate(input.templateId, user);
    // "t" is the row that is stored and sent below, so what is compared here is what goes out.
    if (!input.reviewToken || reviewTokenOf(t) !== input.reviewToken) throw new ApiError(TEMPLATE_CHANGED_MESSAGE, STATUS_CODES.CONFLICT, { code: "TEMPLATE_CHANGED" });
    const fields = fieldsForTemplate(t);
    const resolved = resolveValues(fields, input.values);
    if (!resolved.ok) throw new ApiError(resolved.errors[0]!, STATUS_CODES.BAD_REQUEST);
    const recipients = await this.resolveRecipients(user, input.leadIds, input.reportRecipientIds, input.contactIds);

    const now = this.now();
    let scheduledFor: Date | null = null;
    if (input.sendAt) {
      scheduledFor = new Date(input.sendAt);
      if (Number.isNaN(scheduledFor.getTime())) throw new ApiError("Choose a valid date and time.", STATUS_CODES.BAD_REQUEST);
      if (scheduledFor.getTime() < now.getTime() + MIN_SCHEDULE_LEAD_MS) throw new ApiError("Choose a time at least a minute from now, or use Send Now.", STATUS_CODES.BAD_REQUEST);
      if (scheduledFor.getTime() > now.getTime() + MAX_SCHEDULE_AHEAD_MS) throw new ApiError("A message can be scheduled at most 60 days ahead.", STATUS_CODES.BAD_REQUEST);
    }

    let batch;
    try {
      batch = await this.db.customerMessageBatch.create({
        data: {
          idempotencyKey: key, requestHash, templateSnapshot: snapshotOf(t) as unknown as Prisma.InputJsonValue, templateId: t.id, templateName: t.name, templateLanguage: t.language, templateBody: t.body, values: resolved.values, previewText: renderMessage(t.body, resolved.values),
          status: scheduledFor ? "SCHEDULED" : "PROCESSING", scheduledFor, startedAt: scheduledFor ? null : now, createdById: user.id,
          recipients: { create: recipients.map((r) => ({ leadId: r.leadId, name: r.name, phone: r.phone, status: scheduledFor ? ("SCHEDULED" as const) : ("QUEUED" as const), queuedAt: scheduledFor ? null : now })) },
        },
        include: { recipients: { orderBy: { createdAt: "asc" } } },
      });
    } catch (error) {
      // A second submit of the same key that raced past the lookup above: return the batch the first one created.
      if (error instanceof Object && "code" in error && error.code === "P2002") {
        const again = await this.db.customerMessageBatch.findUnique({ where: { idempotencyKey: key }, include: { recipients: { orderBy: { createdAt: "asc" } } } });
        if (again) return this.replayOf(user, again, requestHash);
      }
      throw error;
    }
    if (scheduledFor) return { ...mapBatch(batch), reused: false };
    // Send now: the request waits for the sending only up to SEND_NOW_WAIT_MS. A large batch (or a slow Meta) keeps sending in the background and the page follows it in Delivery status - so a proxy's
    // request time limit can never turn into a failed-looking request for a batch that is in fact going out. A retry of the same request key returns this batch and never sends again.
    const sending = this.process(batch.id).catch((error) => logger.error(`Customer message batch ${batch.id} failed`, error instanceof Error ? error.message : String(error)));
    await Promise.race([sending, new Promise((r) => setTimeout(r, this.sendNowWaitMs))]);
    return { ...(await this.getBatch(user, batch.id)), reused: false };
  }

  /** The answer for a request key that already has a batch: the same request gets that batch back (nothing is sent again); anything else is refused. */
  private replayOf(user: AuthUser, existing: BatchRow & { recipients: RecipientRow[] }, requestHash: string) {
    if (existing.createdById !== user.id) throw new ApiError("This request key is already used.", STATUS_CODES.CONFLICT);
    if (existing.requestHash !== requestHash) throw new ApiError(REQUEST_CHANGED_MESSAGE, STATUS_CODES.CONFLICT, { code: "REQUEST_CHANGED", batchId: existing.id, batchStatus: existing.status });
    return { ...mapBatch(existing), reused: true };
  }

  // ------------------------------------------------------------------------------------------------ sending

  /** Sends every claimable recipient of one batch. Safe to call twice at once: each recipient is claimed with a compare-and-set, so only one caller sends it. */
  async process(batchId: string): Promise<void> {
    const batch = await this.db.customerMessageBatch.findUnique({ where: { id: batchId } });
    if (!batch || batch.status === "CANCELLED") return;
    const queued = await this.db.customerMessageRecipient.findMany({ where: { batchId, status: "QUEUED" }, orderBy: { createdAt: "asc" }, select: { id: true, phone: true } });
    const values = (Array.isArray(batch.values) ? batch.values : []) as { name: string; value: string }[];
    const { params, paramNames } = payloadParams(values);
    // The creator's rights are checked again at send time (a scheduled batch may be days old): a number that is no longer in a Manager's team, or the Shopify Summary, is never sent.
    const creator = await this.db.user.findUnique({ where: { id: batch.createdById }, select: { id: true, role: true } });
    // allowed at send time: the creator's team, or a number still in the creator's OWN private saved recipients (removing it before the time cancels the send for that number)
    const own = creator ? new Set((await this.db.customerMessageContact.findMany({ where: { ownerId: creator.id, phone: { in: queued.map((q) => q.phone) } }, select: { phone: true } })).map((c) => c.phone)) : new Set<string>();
    const outside = creator ? new Set((await outOfTeamPhones(creator, queued.map((q) => q.phone), this.db)).filter((p) => !own.has(p))) : new Set(queued.map((q) => normalizeMobile(q.phone) ?? q.phone));
    const summaryBlocked = !creator || (!seesCompanyFigures(creator.role) && isShopifySummaryTemplate({ name: batch.templateName, variables: (batch.templateSnapshot as { variables?: unknown } | null)?.variables ?? [] }));
    const templateNow = () => (batch.templateId ? this.db.whatsAppTemplate.findUnique({ where: { id: batch.templateId }, select: { name: true, language: true, status: true, provider: true, body: true, variables: true, category: true, components: true } }) : Promise.resolve(null));

    for (const r of queued) {
      const claim = await this.db.customerMessageRecipient.updateMany({ where: { id: r.id, status: "QUEUED" }, data: { status: "SENDING", attempts: { increment: 1 } } });
      if (claim.count === 0) continue; // another worker owns it
      const at = this.now();
      // Checked again before EVERY recipient: a sync that changes or disables the template while a batch is going out stops the rest of it.
      const refusal = summaryBlocked ? COMPANY_FIGURES_ADMIN_ONLY : outside.has(normalizeMobile(r.phone) ?? r.phone) ? "This number does not belong to your team, so nothing was sent." : refusalAtSendTime(await templateNow(), batch.templateSnapshot, values);
      if (refusal) {
        await this.db.customerMessageRecipient.update({ where: { id: r.id }, data: { status: "FAILED", failedAt: at, error: refusal.slice(0, 500) } });
        continue;
      }
      let sent: { providerMessageId: string | null };
      try {
        sent = await this.sender({ to: r.phone, templateName: batch.templateName, languageCode: batch.templateLanguage, params, paramNames });
      } catch (error) {
        const message = safe(userFacingReason(error, "an internal error"));
        if (!(error instanceof WhatsAppSendError)) logger.error("Customer message send failed unexpectedly", error instanceof Error ? safe(error.message) : String(error));
        if (error instanceof WhatsAppSendError && !error.ambiguous) {
          // Meta answered with a definite refusal (HTTP 4xx, or the CRM has no Meta configuration): nothing was sent.
          await this.db.customerMessageRecipient.update({ where: { id: r.id }, data: { status: "FAILED", failedAt: this.now(), error: message } });
        } else {
          // No answer (timeout / dropped connection / 5xx): it may have been accepted - never re-sent automatically.
          await this.db.customerMessageRecipient.update({ where: { id: r.id }, data: { status: "UNCERTAIN", error: `No answer from WhatsApp (${message}). It may have been delivered, so it was not sent again.` } });
        }
        continue;
      }
      // Outside the try above on purpose: if saving fails here the row stays SENDING (the next tick makes it UNCERTAIN) or SENT - it is never relabelled as a send failure.
      await this.markSent(r.id, sent.providerMessageId, this.now());
    }
    await this.finishIfDone(batchId);
  }

  /**
   * Meta accepted the message: save its id and SENT in ONE statement, then replay any callback that arrived before this point (see applyCustomerMessageStatus: a delivered / read / failed callback can
   * overtake the send response, and is then kept in customer_message_status_events). The row is claimed from SENDING - or from UNCERTAIN, if a stale-send sweep ran while the request was slow.
   */
  private async markSent(id: string, providerMessageId: string | null, at: Date): Promise<void> {
    await this.db.customerMessageRecipient.updateMany({ where: { id, status: { in: ["SENDING", "UNCERTAIN"] } }, data: { status: "SENT", sentAt: at, providerMessageId, error: null } });
    // A failed replay is not a send problem: the callbacks stay buffered and the next tick replays them (sweepBufferedStatusEvents).
    if (providerMessageId) await replayBufferedStatusEvents(this.db, providerMessageId).catch((error) => logger.error("Customer message callback replay failed", error instanceof Error ? error.message : String(error)));
  }

  private async finishIfDone(batchId: string): Promise<void> {
    const open = await this.db.customerMessageRecipient.count({ where: { batchId, status: { in: ["SCHEDULED", "QUEUED", "SENDING"] } } });
    if (open === 0) await this.db.customerMessageBatch.updateMany({ where: { id: batchId, status: "PROCESSING" }, data: { status: "COMPLETED", completedAt: this.now() } });
  }

  /**
   * One scheduler tick (called from the existing report scheduler tick / cron trigger - there is no timer of its own). Safe to run in several processes at once and after any restart:
   *   1. a recipient stuck in SENDING (the worker died after claiming it) becomes UNCERTAIN - never re-sent, because the message may already have gone out;
   *   2. a scheduled batch that is due is claimed with a compare-and-set, so only one process starts it;
   *   3. a batch claimed by a process that died before it queued / sent everything is picked up again - only recipients that were never claimed are sent (SCHEDULED / QUEUED, not SENDING);
   *   4. a batch that is more than CATCH_UP_MS late (the server was down) is NOT sent: its recipients are marked FAILED "missed", because a message sent hours late can be wrong;
   *   5. early webhook events that were never matched are purged after an hour.
   */
  async runDue(): Promise<{ started: number }> {
    const now = this.now();
    const stuck = await this.db.customerMessageRecipient.findMany({ where: { status: "SENDING", updatedAt: { lt: new Date(now.getTime() - STALE_SENDING_MS) } }, select: { id: true, batchId: true } });
    for (const s of stuck) {
      await this.db.customerMessageRecipient.updateMany({ where: { id: s.id, status: "SENDING" }, data: { status: "UNCERTAIN", error: "The server stopped while sending. It may have been delivered, so it was not sent again." } });
      await this.finishIfDone(s.batchId);
    }
    await sweepBufferedStatusEvents(this.db, now).catch((error) => logger.error("Customer message callback sweep failed", error instanceof Error ? error.message : String(error)));

    const due = await this.db.customerMessageBatch.findMany({ where: { status: "SCHEDULED", scheduledFor: { lte: now } }, orderBy: { scheduledFor: "asc" }, take: 20, select: { id: true, scheduledFor: true } });
    let started = 0;
    for (const b of due) {
      const claim = await this.db.customerMessageBatch.updateMany({ where: { id: b.id, status: "SCHEDULED" }, data: { status: "PROCESSING", startedAt: now } });
      if (claim.count === 0) continue;
      started++;
      const lateBy = now.getTime() - (b.scheduledFor?.getTime() ?? now.getTime());
      if (lateBy > CATCH_UP_MS) {
        await this.db.customerMessageRecipient.updateMany({ where: { batchId: b.id, status: "SCHEDULED" }, data: { status: "FAILED", failedAt: now, error: `Missed: it was scheduled for ${b.scheduledFor?.toISOString()} but the server was not running until much later, so it was NOT sent. Schedule it again if it is still needed.` } });
        await this.finishIfDone(b.id);
        continue;
      }
      await this.db.customerMessageRecipient.updateMany({ where: { batchId: b.id, status: "SCHEDULED" }, data: { status: "QUEUED", queuedAt: now } });
      try {
        await this.process(b.id);
      } catch (error) {
        logger.error(`Customer message batch ${b.id} failed`, error instanceof Error ? error.message : String(error));
      }
    }

    // Batches a dead process left half-started: recipients never claimed are still SCHEDULED / QUEUED. Only those are sent (a claimed one is SENDING or later and is never touched).
    const orphaned = await this.db.customerMessageBatch.findMany({ where: { status: "PROCESSING", recipients: { some: { status: { in: ["SCHEDULED", "QUEUED"] }, updatedAt: { lt: new Date(now.getTime() - STALE_BATCH_MS) } } } }, take: 20, select: { id: true, scheduledFor: true, startedAt: true, createdAt: true } });
    for (const b of orphaned) {
      const intended = b.scheduledFor ?? b.startedAt ?? b.createdAt;
      if (now.getTime() - intended.getTime() > CATCH_UP_MS) {
        await this.db.customerMessageRecipient.updateMany({ where: { batchId: b.id, status: { in: ["SCHEDULED", "QUEUED"] } }, data: { status: "FAILED", failedAt: now, error: `Missed: it was due at ${intended.toISOString()} but sending was interrupted until much later, so it was NOT sent. Create it again if it is still needed.` } });
        await this.finishIfDone(b.id);
        continue;
      }
      await this.db.customerMessageRecipient.updateMany({ where: { batchId: b.id, status: "SCHEDULED" }, data: { status: "QUEUED", queuedAt: now } });
      try {
        await this.process(b.id);
      } catch (error) {
        logger.error(`Customer message batch ${b.id} recovery failed`, error instanceof Error ? error.message : String(error));
      }
    }
    return { started };
  }

  /** Cancels a batch that has not started. The creator or an Admin may do it; once sending has begun it cannot be recalled. */
  async cancel(user: AuthUser, batchId: string) {
    const batch = await this.db.customerMessageBatch.findUnique({ where: { id: batchId } });
    if (!batch || !this.canSee(user, batch)) throw new ApiError("Message not found", STATUS_CODES.NOT_FOUND);
    const claim = await this.db.customerMessageBatch.updateMany({ where: { id: batchId, status: "SCHEDULED" }, data: { status: "CANCELLED", cancelledAt: this.now() } });
    if (claim.count === 0) throw new ApiError(batch.status === "CANCELLED" ? "This message was already cancelled." : "Sending has already started, so it cannot be cancelled.", STATUS_CODES.CONFLICT);
    await this.db.customerMessageRecipient.updateMany({ where: { batchId, status: "SCHEDULED" }, data: { status: "CANCELLED" } });
    return this.getBatch(user, batchId);
  }

  // ------------------------------------------------------------------------------------------------ tracking

  private canSee(user: AuthUser, batch: { createdById: string }): boolean {
    return user.role === Role.ADMIN || batch.createdById === user.id;
  }

  async getBatch(user: AuthUser, id: string) {
    const b = await this.db.customerMessageBatch.findUnique({ where: { id }, include: { recipients: { orderBy: { createdAt: "asc" } } } });
    if (!b || !this.canSee(user, b)) throw new ApiError("Message not found", STATUS_CODES.NOT_FOUND);
    return mapBatch(b);
  }

  /** Newest first: every batch for an Admin, the user's own for a Manager. Recipient rows carry the status, Meta's message id, the times and the failure reason. */
  async list(user: AuthUser, take = 30) {
    const rows = await this.db.customerMessageBatch.findMany({ where: user.role === Role.ADMIN ? {} : { createdById: user.id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: Math.min(Math.max(take, 1), 100), include: { recipients: { orderBy: { createdAt: "asc" } } } });
    return rows.map((b) => ({ ...mapBatch(b), counts: countStatuses(b.recipients) }));
  }
}

export function countStatuses(recipients: { status: string }[]) {
  const c: Record<string, number> = { SCHEDULED: 0, QUEUED: 0, SENDING: 0, SENT: 0, DELIVERED: 0, READ: 0, FAILED: 0, UNCERTAIN: 0, CANCELLED: 0 };
  for (const r of recipients) c[r.status] = (c[r.status] ?? 0) + 1;
  return c;
}

// ------------------------------------------------------------------------------------------------ Meta webhook

export interface CustomerStatusEvent { providerMessageId: string; status: "SENT" | "DELIVERED" | "READ" | "FAILED"; timestamp: Date; errorCode?: string; errorMessage?: string }

type Row = { id: string; status: string; sentAt: Date | null; deliveredAt: Date | null; readAt: Date | null; failedAt: Date | null };
interface Change { data: Record<string, unknown>; guard: Record<string, unknown> }

/**
 * What one status callback changes on one recipient row - or null for nothing (a duplicate, or an event that would move the status backwards). Pure.
 * Status only moves forward: SENT < DELIVERED < READ. FAILED replaces a message that was only accepted (SENT / sending / uncertain) but never a DELIVERED or READ one. A late DELIVERED after READ
 * only fills in its own missing timestamp. Every change carries a `guard`: the update is applied only if the row still looks the way it did when we decided (compare-and-set), so two callbacks
 * handled at the same moment can never overwrite each other (a DELIVERED can never replace a READ that was written a millisecond earlier).
 */
export function planStatusChange(row: Row, event: CustomerStatusEvent): Change | null {
  const rank = RANK[row.status] ?? 0;
  const at = event.timestamp;
  switch (event.status) {
    case "DELIVERED":
      if (row.status === "CANCELLED") return null;
      if (rank < 2) return { data: { status: "DELIVERED", deliveredAt: at, error: null }, guard: { status: row.status } };
      return row.deliveredAt ? null : { data: { deliveredAt: at }, guard: { deliveredAt: null } };
    case "READ":
      if (row.status === "CANCELLED") return null;
      if (rank < 3) return { data: { status: "READ", readAt: at, error: null, ...(row.deliveredAt ? {} : { deliveredAt: at }) }, guard: { status: row.status } };
      return row.readAt ? null : { data: { readAt: at }, guard: { readAt: null } };
    case "FAILED":
      if (["SENT", "SENDING", "UNCERTAIN", "QUEUED"].includes(row.status)) {
        return { data: { status: "FAILED", failedAt: at, error: (event.errorMessage ?? event.errorCode ?? "WhatsApp reported that the message could not be delivered").slice(0, 500) }, guard: { status: row.status } };
      }
      return null;
    case "SENT":
      if (row.status === "UNCERTAIN" || row.status === "SENDING") return { data: { status: "SENT", sentAt: row.sentAt ?? at, error: null }, guard: { status: row.status } };
      return null;
  }
}

/** Applies one callback to every row carrying that Meta message id. Retries a lost compare-and-set against the fresh row, so concurrent callbacks all land. Returns the number of rows changed. */
async function applyToRows(db: DbClient, providerMessageId: string, event: CustomerStatusEvent): Promise<{ matched: number; changed: number }> {
  const rows = await db.customerMessageRecipient.findMany({ where: { providerMessageId }, select: { id: true } });
  let changed = 0;
  for (const { id } of rows) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const row = await db.customerMessageRecipient.findUnique({ where: { id }, select: { id: true, status: true, sentAt: true, deliveredAt: true, readAt: true, failedAt: true } });
      if (!row) break;
      const plan = planStatusChange(row, event);
      if (!plan) break;
      const done = await db.customerMessageRecipient.updateMany({ where: { id, ...plan.guard } as never, data: plan.data as never });
      if (done.count > 0) { changed++; break; }
      // lost the race to a concurrent callback: decide again against the new state
    }
  }
  return { matched: rows.length, changed };
}

/**
 * Applies one Meta status callback to a Customer Message recipient, matched by Meta's own message id. Called from WhatsAppService.recordStatusUpdate AFTER the webhook's signature check and
 * de-duplication. Idempotent and order-independent. Returns how many rows changed.
 *
 * THE EARLY-CALLBACK RACE: Meta can report "delivered" / "read" before the CRM has stored the message id from its own send response, so there is no row to match yet. Such a callback is NOT dropped:
 * while any Customer Message send is in flight it is saved in customer_message_status_events (durable, unique per id + status so a duplicate is ignored) and replayed by markSent the moment the id is saved.
 * Both sides re-check after writing (the callback re-looks for the row after saving the event; markSent replays after saving the id), so whichever happens second always sees the other's write.
 * A callback with no in-flight send is for some other message (a report, an inbox chat) and is not stored.
 */
export async function applyCustomerMessageStatus(db: DbClient, provider: string, event: CustomerStatusEvent): Promise<number> {
  if (provider !== "META" || !event.providerMessageId) return 0;
  const direct = await applyToRows(db, event.providerMessageId, event);
  if (direct.matched > 0) return direct.changed;

  const inFlight = await db.customerMessageRecipient.findFirst({ where: { status: "SENDING" }, select: { id: true } });
  // Nothing is mid-send. A send may have finished BETWEEN the lookup above and this check (it saved the id and found nothing buffered): its id is committed by now, so look once more.
  if (!inFlight) return (await applyToRows(db, event.providerMessageId, event)).changed;
  // Housekeeping at the only place rows are added, so the buffer stays bounded even when no scheduler tick runs: anything older than EVENT_RETENTION_MS can no longer belong to a send in flight (a send gives up after ~10 s and a stuck one becomes UNCERTAIN after 5 min).
  await db.customerMessageStatusEvent.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - EVENT_RETENTION_MS) } } }).catch(() => undefined);
  await db.customerMessageStatusEvent.createMany({
    data: [{ providerMessageId: event.providerMessageId, status: event.status, occurredAt: event.timestamp, errorCode: event.errorCode?.slice(0, 100) ?? null, errorMessage: event.errorMessage?.slice(0, 500) ?? null }],
    skipDuplicates: true,
  });
  // markSent may have saved the id between our first look and the insert above: if so, replay it ourselves.
  return replayBufferedStatusEvents(db, event.providerMessageId);
}

/** Replays every buffered callback whose message id is now stored (a process may have stopped between saving the id and replaying), THEN purges what is older than the retention - never the other way round. */
export async function sweepBufferedStatusEvents(db: DbClient, now: Date): Promise<void> {
  const waiting = await db.customerMessageStatusEvent.findMany({ distinct: ["providerMessageId"], orderBy: { providerMessageId: "asc" }, take: 500, select: { providerMessageId: true } });
  if (waiting.length > 0) {
    const known = await db.customerMessageRecipient.findMany({ where: { providerMessageId: { in: waiting.map((w) => w.providerMessageId) } }, select: { providerMessageId: true } });
    for (const k of known) await replayBufferedStatusEvents(db, k.providerMessageId!);
  }
  await db.customerMessageStatusEvent.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - EVENT_RETENTION_MS) } } });
}

/** Replays (then deletes) the callbacks kept for one Meta message id, oldest first. Called once the id is stored on its recipient. A replay with no matching row keeps the events for the next attempt. */
export async function replayBufferedStatusEvents(db: DbClient, providerMessageId: string): Promise<number> {
  const events = await db.customerMessageStatusEvent.findMany({ where: { providerMessageId }, orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }] });
  if (events.length === 0) return 0;
  let changed = 0;
  let matched = 0;
  for (const e of events) {
    const r = await applyToRows(db, providerMessageId, { providerMessageId, status: e.status as CustomerStatusEvent["status"], timestamp: e.occurredAt, ...(e.errorCode ? { errorCode: e.errorCode } : {}), ...(e.errorMessage ? { errorMessage: e.errorMessage } : {}) });
    matched = Math.max(matched, r.matched);
    changed += r.changed;
  }
  if (matched > 0) await db.customerMessageStatusEvent.deleteMany({ where: { id: { in: events.map((e) => e.id) } } });
  return changed;
}

export type { TemplateField };
