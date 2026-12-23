import { Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "@/lib/prisma.js";
import type { DbClient } from "@/lib/leadScope.js";
import { normalizeMobile } from "@/lib/leadIdentity.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { fullName } from "../orders/orders.filters.js";
import LeadService from "../lead/lead.service.js";
import { leadListScope } from "../lead/lead.listing.js";
import WhatsAppMessagingService, { TEMPLATE_STATUS_MESSAGES } from "./whatsapp.messaging.service.js";
import { ORDER_ONLY_VARIABLES, classifyVariable, resolveTemplateVariables } from "./whatsapp.variable-resolver.js";
import { renderTemplateBody } from "./whatsapp.template.variables.js";
import { MAX_JOB_RECIPIENTS } from "./whatsapp.lead-bulk.types.js";
import { MARKETING_LIMIT_LABEL, META_MARKETING_LIMIT_CODE, isMarketingCategory, isMarketingLimitCode, marketingBlockedLeadIds, marketingLimitReason } from "./whatsapp.marketing-limit.js";
import type { LeadBulkCreateInput, LeadBulkDisplayStatus, LeadBulkInput, LeadBulkPreview, LeadBulkProgress, LeadBulkRecipientClass, LeadBulkRecipientPlan, LeadBulkRecipientRow } from "./whatsapp.lead-bulk.types.js";

// Bulk template sending from All Leads. This file decides WHO gets WHAT (resolve the selection with the list's own query, classify every lead, never send a half-filled message) and records the job.
// Sending itself is the worker's (whatsapp.lead-bulk.worker.ts), which calls the same WhatsAppMessagingService.send() every other template send uses.

const RECENT_WINDOW_MS = 24 * 60 * 60_000;
const AFFECTED_LIMIT = 200;
const SAMPLE_COUNT = 3;
const CHUNK = 1000;

const EMPTY_SUMMARY: Record<LeadBulkRecipientClass, number> = { READY: 0, MISSING_VARIABLE: 0, INVALID_PHONE: 0, OPTED_OUT: 0, CUSTOMER_DEACTIVATED: 0, DUPLICATE_PHONE: 0, RECENTLY_SENT: 0, MARKETING_LIMITED: 0 };

const chunks = <T>(items: T[], n = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
};

interface Classified {
  template: LeadBulkPreview["template"] & { status: string; provider: string };
  total: number;
  requiredManual: string[];
  plans: LeadBulkRecipientPlan[];
}

export class WhatsAppLeadBulkService {
  private readonly leads = new LeadService();

  constructor(
    private readonly db: DbClient = prisma,
    private readonly messaging: WhatsAppMessagingService = new WhatsAppMessagingService(db),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The leads the caller selected: the explicit ids (kept only if inside their lead scope) or everything the filter matches across every page. */
  private async resolveIds(user: AuthUser, input: LeadBulkInput): Promise<string[]> {
    let ids: string[];
    if (input.filter) ids = await this.leads.resolveLeadIds(user, input.filter);
    else {
      const unique = [...new Set(input.leadIds ?? [])];
      // The same scope the All Leads list applies, so ids picked on the page are always inside it (a Manager: leads assigned to them).
      const scope = leadListScope(user);
      const rows = await this.db.lead.findMany({ where: { AND: [{ id: { in: unique } }, scope] }, select: { id: true }, orderBy: { id: "asc" } });
      ids = rows.map((r) => r.id);
    }
    if (ids.length === 0) throw new ApiError("No leads match this selection", STATUS_CODES.BAD_REQUEST);
    if (ids.length > MAX_JOB_RECIPIENTS) throw new ApiError(`${ids.length.toLocaleString("en-IN")} leads match. One send is limited to ${MAX_JOB_RECIPIENTS.toLocaleString("en-IN")}: narrow the filter and send in parts.`, STATUS_CODES.BAD_REQUEST);
    if (input.expectedTotal !== undefined && input.expectedTotal !== ids.length) {
      throw new ApiError(`The leads changed: ${ids.length.toLocaleString("en-IN")} match now, but ${input.expectedTotal.toLocaleString("en-IN")} were selected. Reload the list and try again; nothing was sent.`, STATUS_CODES.CONFLICT);
    }
    return ids;
  }

  private async loadTemplate(user: AuthUser, templateId: string, anyLeadId: string): Promise<Classified["template"]> {
    const t = await this.db.whatsAppTemplate.findUnique({ where: { id: templateId }, select: { id: true, name: true, status: true, provider: true, language: true, category: true, body: true, variables: true } });
    if (!t) throw new ApiError("Template not found", STATUS_CODES.NOT_FOUND);
    if (t.status !== "APPROVED") throw new ApiError(TEMPLATE_STATUS_MESSAGES[t.status] ?? "This template cannot be sent.", STATUS_CODES.BAD_REQUEST);
    if (t.provider !== "META") throw new ApiError("Only approved Meta WhatsApp templates can be sent in bulk.", STATUS_CODES.BAD_REQUEST);
    const provider = await this.messaging.describeTemplateProvider(user, anyLeadId);
    if (provider.message) throw new ApiError(provider.message, STATUS_CODES.SERVICE_UNAVAILABLE);
    const variables = Array.isArray(t.variables) ? (t.variables as string[]) : [];
    const orderOnly = variables.filter((v) => ORDER_ONLY_VARIABLES.has(v));
    if (orderOnly.length > 0) throw new ApiError(`This template needs order details (${orderOnly.join(", ")}), which a send to leads cannot fill. Choose a template without them.`, STATUS_CODES.BAD_REQUEST);
    return { id: t.id, name: t.name, language: t.language, category: t.category, body: t.body, variables, status: t.status, provider: t.provider };
  }

  /** Every selected lead gets exactly one classification; only READY ones are ever sent to. Reads in chunks, never one query per lead. */
  async classify(user: AuthUser, input: LeadBulkInput): Promise<Classified> {
    const ids = await this.resolveIds(user, input);
    const template = await this.loadTemplate(user, input.templateId, ids[0]!);
    const manualValues = input.manualValues ?? {};
    const fallbacks = input.fallbackValues ?? {};
    const requiredManual = template.variables.filter((v) => classifyVariable(v) === "manual" && !manualValues[v]?.trim());
    if (requiredManual.length > 0) return { template, total: ids.length, requiredManual, plans: [] };

    const recentSince = new Date(this.now().getTime() - RECENT_WINDOW_MS);
    const plans: LeadBulkRecipientPlan[] = [];
    const seenPhone = new Map<string, string>();

    for (const part of chunks(ids)) {
      const [leads, optedOut, recent] = await Promise.all([
        this.db.lead.findMany({ where: { id: { in: part } }, select: { id: true, firstName: true, lastName: true, mobile: true, normalizedMobile: true, email: true, workingStatus: true }, orderBy: { id: "asc" } }),
        this.db.communicationPreference.findMany({ where: { leadId: { in: part }, channel: "WHATSAPP", status: "OPTED_OUT" }, select: { leadId: true } }),
        this.db.whatsAppMessage.findMany({ where: { leadId: { in: part }, templateId: template.id, direction: "OUTBOUND", status: { not: "FAILED" }, createdAt: { gte: recentSince } }, select: { leadId: true }, distinct: ["leadId"] }),
      ]);
      const opted = new Set(optedOut.map((o) => o.leadId));
      // Meta refused a marketing message to these numbers in the last 24 h (error 131049): they are not asked again, and nothing resends them by itself later - a later send is a new one that is checked again here.
      const limited = isMarketingCategory(template.category) ? await marketingBlockedLeadIds(this.db, part, this.now()) : new Set<string>();
      const recentIds = new Set(recent.map((r) => r.leadId));

      for (const lead of leads) {
        const name = fullName(lead.firstName, lead.lastName);
        const mobile = lead.mobile ?? lead.normalizedMobile;
        const base = { leadId: lead.id, name, mobile, overrides: {} as Record<string, string>, resolvedBody: null as string | null };
        const skip = (status: LeadBulkRecipientClass, reason: string) => plans.push({ ...base, status, reason });

        if (lead.workingStatus === "DEACTIVATED") skip("CUSTOMER_DEACTIVATED", "This lead's profile has been deactivated");
        else if (!lead.normalizedMobile) skip("INVALID_PHONE", "No valid WhatsApp/mobile number on file");
        else if (opted.has(lead.id)) skip("OPTED_OUT", "Opted out of WhatsApp messages");
        else if (recentIds.has(lead.id)) skip("RECENTLY_SENT", "This template was already sent to this lead in the last 24 hours");
        else if (limited.has(lead.id)) skip("MARKETING_LIMITED", marketingLimitReason("Meta recently refused a marketing message to this number; it can be tried again after 24 hours"));
        else {
          const phone = normalizeMobile(lead.normalizedMobile) ?? lead.normalizedMobile;
          const first = seenPhone.get(phone);
          if (first) {
            skip("DUPLICATE_PHONE", `Same phone number as ${first}: the message goes to that lead once`);
            continue;
          }
          const resolution = resolveTemplateVariables(template.variables, { lead: { firstName: lead.firstName, lastName: lead.lastName, mobile: lead.mobile, normalizedMobile: lead.normalizedMobile, email: lead.email }, order: null }, manualValues);
          const missing = resolution.fields.filter((f) => f.value === null);
          const unfillable = missing.filter((f) => !fallbacks[f.name]?.trim());
          if (unfillable.length > 0) {
            skip("MISSING_VARIABLE", `No value for ${unfillable.map((f) => f.name).join(", ")}`);
            continue;
          }
          const overrides = Object.fromEntries(missing.map((f) => [f.name, fallbacks[f.name]!.trim()]));
          seenPhone.set(phone, name);
          plans.push({ ...base, status: "READY", reason: null, overrides, resolvedBody: renderTemplateBody(template.body, { ...resolution.values, ...overrides }) });
        }
      }
    }
    return { template, total: ids.length, requiredManual: [], plans };
  }

  async preview(user: AuthUser, input: LeadBulkInput): Promise<LeadBulkPreview> {
    const c = await this.classify(user, input);
    const summary = { ...EMPTY_SUMMARY };
    for (const p of c.plans) summary[p.status] += 1;
    const notSent = c.plans.filter((p) => p.status !== "READY");
    return {
      template: { id: c.template.id, name: c.template.name, language: c.template.language, category: c.template.category, body: c.template.body, variables: c.template.variables },
      totalMatched: c.total,
      requiredManual: c.requiredManual,
      summary,
      affected: notSent.slice(0, AFFECTED_LIMIT).map((p) => ({ leadId: p.leadId, name: p.name, mobile: p.mobile, status: p.status, reason: p.reason ?? "" })),
      affectedTruncated: notSent.length > AFFECTED_LIMIT,
      samples: c.plans.filter((p) => p.status === "READY").slice(0, SAMPLE_COUNT).map((p) => ({ leadId: p.leadId, name: p.name, body: p.resolvedBody ?? "" })),
    };
  }

  /** Confirms a send. Safe to call twice with the same idempotency key (a double click, a retried request): the second call returns the first job and sends nothing new. */
  async createJob(user: AuthUser, input: LeadBulkCreateInput): Promise<LeadBulkProgress> {
    const existing = await this.db.whatsAppCampaign.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, createdById: true, kind: true } });
    if (existing) {
      if (existing.kind !== "LEAD_BULK" || existing.createdById !== user.id) throw new ApiError("This request key is already used", STATUS_CODES.CONFLICT);
      return this.getProgress(user, existing.id);
    }

    const c = await this.classify(user, input);
    if (c.requiredManual.length > 0) throw new ApiError(`Enter a value for ${c.requiredManual.join(", ")} before sending`, STATUS_CODES.BAD_REQUEST);
    const ready = c.plans.filter((p) => p.status === "READY");
    if (ready.length === 0) throw new ApiError("None of the selected leads can be messaged (see the reasons in the review). Nothing was sent.", STATUS_CODES.BAD_REQUEST);

    const id = await this.db.$transaction(
      async (tx) => {
        const job = await tx.whatsAppCampaign.create({
          data: {
            kind: "LEAD_BULK",
            name: `Bulk send: ${c.template.name} (${c.plans.length.toLocaleString("en-IN")} leads)`,
            status: "RUNNING",
            templateId: c.template.id,
            filters: {},
            config: { manualValues: input.manualValues ?? {}, fallbackValues: input.fallbackValues ?? {}, selection: input.filter ? { filter: input.filter } : { leadCount: input.leadIds?.length ?? 0 } } as Prisma.InputJsonValue,
            idempotencyKey: input.idempotencyKey,
            createdById: user.id,
            startedAt: this.now(),
            recipientCount: c.plans.length,
          },
          select: { id: true },
        });
        for (const part of chunks(c.plans)) {
          await tx.whatsAppCampaignRecipient.createMany({
            data: part.map((p) => ({ campaignId: job.id, leadId: p.leadId, status: p.status === "READY" ? ("PENDING" as const) : ("SKIPPED" as const), failureReason: p.reason, overrides: (Object.keys(p.overrides).length > 0 ? p.overrides : undefined) as Prisma.InputJsonValue | undefined })),
            skipDuplicates: true,
          });
        }
        return job.id;
      },
      { timeout: 60_000, maxWait: 10_000 },
    ).catch(async (error: unknown) => {
      // Two identical confirmations raced: the loser's insert hit the unique key. Return the winner's job.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const winner = await this.db.whatsAppCampaign.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
        if (winner) return winner.id;
      }
      throw error;
    });
    return this.getProgress(user, id);
  }

  private async loadJobFor(user: AuthUser, id: string) {
    const job = await this.db.whatsAppCampaign.findFirst({
      where: { id, kind: "LEAD_BULK" },
      select: { id: true, name: true, status: true, templateId: true, template: { select: { id: true, name: true } }, createdById: true, createdBy: { select: { id: true, name: true } }, createdAt: true, completedAt: true, failureReason: true, pausedUntil: true },
    });
    // A manager sees only the jobs they started; out of reach reads the same as missing.
    if (!job || (user.role !== "ADMIN" && job.createdById !== user.id)) throw new ApiError("Bulk send not found", STATUS_CODES.NOT_FOUND);
    return job;
  }

  async getProgress(user: AuthUser, id: string): Promise<LeadBulkProgress> {
    const job = await this.loadJobFor(user, id);
    const r = (where: Prisma.WhatsAppCampaignRecipientWhereInput) => this.db.whatsAppCampaignRecipient.count({ where: { campaignId: id, ...where } });
    const [total, pending, skipped, recipientFailed, submitted, delivered, read, messageFailed, reasonRows, marketingLimited] = await Promise.all([
      r({}),
      r({ status: { in: ["PENDING", "CLAIMED"] } }),
      r({ status: "SKIPPED" }),
      r({ status: "FAILED" }),
      r({ whatsAppMessage: { status: { in: ["SENT", "QUEUED"] } } }),
      r({ whatsAppMessage: { status: "DELIVERED" } }),
      r({ whatsAppMessage: { status: "READ" } }),
      r({ status: "SENT", whatsAppMessage: { status: "FAILED" } }),
      this.db.whatsAppCampaignRecipient.groupBy({ by: ["failureReason"], where: { campaignId: id, status: { in: ["SKIPPED", "FAILED"] }, failureReason: { not: null } }, _count: { _all: true }, orderBy: { _count: { failureReason: "desc" } }, take: 8 }),
      r({ whatsAppMessage: { status: "FAILED", errorCode: META_MARKETING_LIMIT_CODE } }),
    ]);
    return {
      id: job.id,
      name: job.name,
      status: job.status,
      template: job.template,
      createdBy: job.createdBy,
      createdAt: job.createdAt.toISOString(),
      completedAt: job.completedAt?.toISOString() ?? null,
      failureReason: job.failureReason,
      pausedUntil: job.pausedUntil && job.pausedUntil > this.now() ? job.pausedUntil.toISOString() : null,
      counts: { total, pending, submitted, delivered, read, failed: recipientFailed + messageFailed, skipped, marketingLimited },
      reasons: reasonRows.map((g) => ({ reason: g.failureReason ?? "", count: g._count._all })),
    };
  }

  async listJobs(user: AuthUser): Promise<LeadBulkProgress[]> {
    const rows = await this.db.whatsAppCampaign.findMany({ where: { kind: "LEAD_BULK", ...(user.role === "ADMIN" ? {} : { createdById: user.id }) }, select: { id: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 10 });
    return Promise.all(rows.map((j) => this.getProgress(user, j.id)));
  }

  async listRecipients(user: AuthUser, id: string, query: { page: number; pageSize: number; status?: LeadBulkDisplayStatus }) {
    await this.loadJobFor(user, id);
    const byStatus: Record<LeadBulkDisplayStatus, Prisma.WhatsAppCampaignRecipientWhereInput> = {
      PENDING: { status: { in: ["PENDING", "CLAIMED"] } },
      SUBMITTED: { whatsAppMessage: { status: { in: ["SENT", "QUEUED"] } } },
      DELIVERED: { whatsAppMessage: { status: "DELIVERED" } },
      READ: { whatsAppMessage: { status: "READ" } },
      FAILED: { OR: [{ status: "FAILED" }, { status: "SENT", whatsAppMessage: { status: "FAILED" } }] },
      SKIPPED: { status: "SKIPPED" },
    };
    const where: Prisma.WhatsAppCampaignRecipientWhereInput = { campaignId: id, ...(query.status ? byStatus[query.status] : {}) };
    const [totalItems, rows] = await Promise.all([
      this.db.whatsAppCampaignRecipient.count({ where }),
      this.db.whatsAppCampaignRecipient.findMany({
        where,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: { leadId: true, status: true, failureReason: true, attemptedAt: true, lead: { select: { firstName: true, lastName: true, mobile: true, normalizedMobile: true } }, whatsAppMessage: { select: { status: true, errorMessage: true, errorCode: true, sentAt: true } } },
      }),
    ]);
    const items: LeadBulkRecipientRow[] = rows.map((row) => {
      const m = row.whatsAppMessage?.status ?? null;
      const status: LeadBulkDisplayStatus = row.status === "SKIPPED" ? "SKIPPED" : row.status === "FAILED" || m === "FAILED" ? "FAILED" : m === "DELIVERED" ? "DELIVERED" : m === "READ" ? "READ" : row.status === "SENT" ? "SUBMITTED" : "PENDING";
      const limit = m === "FAILED" && isMarketingLimitCode(row.whatsAppMessage?.errorCode);
      return {
        leadId: row.leadId,
        name: fullName(row.lead.firstName, row.lead.lastName),
        mobile: row.lead.mobile ?? row.lead.normalizedMobile,
        status,
        reason: row.failureReason ?? (limit ? marketingLimitReason(row.whatsAppMessage?.errorMessage) : m === "FAILED" ? (row.whatsAppMessage?.errorMessage ?? "Meta reported the message as failed") : null),
        errorCode: row.whatsAppMessage?.errorCode ?? null,
        notDeliveredLabel: limit ? MARKETING_LIMIT_LABEL : null,
        messageStatus: m,
        at: (row.whatsAppMessage?.sentAt ?? row.attemptedAt)?.toISOString() ?? null,
      };
    });
    return { items, pagination: { page: query.page, pageSize: query.pageSize, totalItems, totalPages: Math.ceil(totalItems / query.pageSize) } };
  }

  /** Stops a running job: nothing more is sent; recipients not yet handed to Meta are skipped. Messages already submitted stay as they are. */
  async cancelJob(user: AuthUser, id: string): Promise<LeadBulkProgress> {
    const job = await this.loadJobFor(user, id);
    if (job.status !== "RUNNING") throw new ApiError(`A ${job.status.toLowerCase()} bulk send cannot be cancelled`, STATUS_CODES.BAD_REQUEST);
    const won = await this.db.whatsAppCampaign.updateMany({ where: { id, status: "RUNNING" }, data: { status: "CANCELLED", cancelledAt: this.now() } });
    if (won.count === 1) await this.db.whatsAppCampaignRecipient.updateMany({ where: { campaignId: id, status: "PENDING" }, data: { status: "SKIPPED", failureReason: "Cancelled before it was sent" } });
    return this.getProgress(user, id);
  }
}

export default WhatsAppLeadBulkService;
