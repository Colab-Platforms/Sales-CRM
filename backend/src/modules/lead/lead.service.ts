import { IN_LEAD_LIST, leadListEligibility, leadListScope, WHATSAPP_INTERESTED } from "./lead.listing.js";
import { LEAD_EXPORT_SELECT, type ExportLead } from "./lead.export.js";
import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { prisma } from "@/lib/prisma.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { generateLeadNumber } from "@/utils/leadNumber.js";
import { statusForRole } from "@/lib/leadStatusView.js";
import { logger } from "@/utils/logger.js";
import { FOLLOW_UP_TASK_TYPES, completePendingFollowUps, parseFollowUpAt, scheduleFollowUp } from "../tasks/tasks.followup.js";
// Root-cause fix: this used to import from @/utils/normalize.js, a second, DIFFERENT normalizeMobile
// that just strips non-digit characters - no "+" prefix, no default-country-code inference for a bare
// 10-digit number. Every lead ever created here (createLead - including the WhatsApp page's "Create
// Contact" - and createLeadFromSource, used by WhatsApp-inbound auto-creation, Shopify and Meta
// imports) got a normalizedMobile in that divergent shape, while whatsapp.matching.ts's
// matchSenderToLead has only ever matched against @/lib/leadIdentity.js's canonical "+"-prefixed
// form. That mismatch is what kept manufacturing brand-new "legacy-format" leads for this task's
// matching fix to work around - the matching-side patches were treating the symptom; this is the
// actual source. @/lib/leadIdentity.js is the one canonical phone/email identity function used
// everywhere else in the codebase (shopify.persist.ts, whatsapp.matching.ts, etc.) - this file now
// agrees with them, so a lead created here will always be found by the same lookup a WhatsApp reply
// (or a Shopify/Meta match) uses, with no special-casing needed on either side.
import { normalizeMobile, normalizeEmail } from "@/lib/leadIdentity.js";
import { isAbandonedImportBatch } from "@/lib/importBatchKind.js";
import { bucketToday } from "@/lib/leadBucket.js";
import { ASSIGN_SYNC_LIMIT, getAssignJob, hasRunningJob, startAssignJob } from "./lead.assign-job.js";
import { AssignPlanError, distribution, planGroup, type PlanGroupInput, type PlannedLead } from "./lead.assign-plan.js";
import { nextPoolMember } from "../abandonment/abandonment.pool.js";
import {
  Role,
  UserStatus,
  ImportBatchStatus,
  AssignmentType,
  ActivityType,
  TaskType,
  TaskStatus,
} from "../../../generated/prisma/enums.js";
import { Prisma } from "../../../generated/prisma/client.js";
import { AI_AGENT_INCLUDE, aiAgentTag, aiAgentWhere } from "../agency/agency.tag.js";
import type { User, Lead } from "../../../generated/prisma/client.js";
import type { AuthUser } from "@/middlewares/auth.js";
import type {
  LeadIdFilter,
  LeadFilters,
  CreateLeadBody,
  UpdateLeadBody,
  ListLeadsQuery,
  BulkAssignManagerBody,
  BulkAssignSalespersonBody,
  AssignPlanGroupBody,
  BulkUpdateStatusBody,
} from "./lead.types.js";
import { publicMessage } from "../../utils/publicErrors.js";
import { keepOptOutsOfDeletedLeads } from "../whatsapp/whatsapp.opt-out.js";

type TxClient = Prisma.TransactionClient;

interface ParsedImportRow {
  firstName: string;
  lastName?: string;
  mobile?: string;
  normalizedMobile?: string;
  email?: string;
  normalizedEmail?: string;
  requirement?: string;
  location?: string;
  sourceName?: string;
}

interface ImportRowError {
  row: number;
  reason: string;
}

const leadListInclude = {
  source: { select: { id: true, name: true, code: true } },
  owner: { select: { id: true, name: true, username: true } },
  assignedManager: { select: { id: true, name: true, username: true } },
  group: { select: { id: true, name: true } },
  importBatch: { select: { fileName: true, uploadedBy: { select: { id: true, name: true, role: true } } } },
  // The lead's pending call back / follow up reminder (at most one - scheduling a new one replaces it),
  // so the UI can show the time that's currently set and pre-fill it when rescheduling.
  tasks: {
    where: { status: TaskStatus.PENDING, type: { in: [...FOLLOW_UP_TASK_TYPES] } },
    select: { id: true, type: true, scheduledAt: true },
    orderBy: { scheduledAt: "asc" },
    take: 1,
  },
  calls: {
    select: {
      id: true,
      provider: true,
      direction: true,
      status: true,
      startedAt: true,
      answeredAt: true,
      endedAt: true,
      durationSeconds: true,
      recording: { select: { recordingUrl: true } },
      agent: { select: { id: true, name: true } },
      notes: true,
      outcome: { select: { id: true, name: true, code: true } },
    },
    orderBy: { createdAt: "desc" },
  },
  // Campaign segment tags (relation, any number per lead) - shown wherever the lead appears. Customer classification (customerClass) is a plain column on the lead.
  segments: { select: { segment: { select: { id: true, name: true, color: true, isActive: true } } }, orderBy: { addedAt: "asc" as const } },
  // The "AI Agent" tag: the latest request the external AI calling agency made about this lead (see agency.repo recordAiAgentActivity). Separate from owner / assignedManager, which are human telecallers.
  ...AI_AGENT_INCLUDE,
} satisfies Prisma.LeadInclude;

export { aiAgentTag };

// The list screen loads a lead's call history only when a row is opened (GET calls), so a page of leads does not carry it.
const { calls: _callHistory, ...leadPageInclude } = leadListInclude;

const EXPORT_BATCH = 500;
const MAX_FILTER_ASSIGN = 100_000;
const BULK_DELETE_CHUNK = 500;
const ASSIGN_CHUNK = 2500;
const MAX_PLAN_GROUPS = 20;
const MAX_PLAN_LEADS = 20_000;

class LeadService {
  // Salespersons see their calls (status, duration) but can't hear the recording —
  // only managers/admins can listen. Strip the URL out rather than the whole call.
  // They also never see the ASSIGNED status (shown as NEW), see statusForRole.
  private presentForRole<T extends { workingStatus: Lead["workingStatus"]; calls: { recording: { recordingUrl: string | null } | null }[]; activities: { createdAt: Date; title: string | null; metadata: Prisma.JsonValue | null }[]; _count: { activities: number } }>(
    lead: T,
    role: Role,
  ): Omit<T, "activities" | "_count" | "segments"> & { segments: { id: string; name: string; color: string; isActive: boolean }[]; aiAgent: ReturnType<typeof aiAgentTag> } {
    const { activities, _count, ...rest } = lead;
    // segments come back as [{ segment }] from the relation table; the API exposes the flat tag list
    const flatSegments = ((rest as { segments?: { segment: unknown }[] }).segments ?? []).map((s) => s.segment);
    const entity = { ...rest, segments: flatSegments, aiAgent: aiAgentTag(activities, _count.activities) } as unknown as Omit<T, "activities" | "_count" | "segments"> & { segments: { id: string; name: string; color: string; isActive: boolean }[]; aiAgent: ReturnType<typeof aiAgentTag> };
    if (role !== Role.SALESPERSON) return entity;
    return {
      ...entity,
      workingStatus: statusForRole(entity.workingStatus, role),
      calls: entity.calls.map((call) => (call.recording ? { ...call, recording: { recordingUrl: null } } : call)),
    };
  }

  private buildScopeWhere(user: AuthUser): Prisma.LeadWhereInput {
    return leadListScope(user);
  }

  async listLeads(user: AuthUser, query: ListLeadsQuery) {
    const where = await this.buildListWhere(user, query);
    const skip = (query.page - 1) * query.limit;

    const [data, total] = await Promise.all([
      prisma.lead.findMany({
        where,
        include: leadPageInclude,
        omit: { importData: true }, // Only the LPL disposition belongs on the list.
        // id breaks ties: rows created in one batch (an import chunk) share a created_at, and without a unique tie-break pages overlap or skip rows
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip,
        take: query.limit,
      }),
      prisma.lead.count({ where }),
    ]);

    const interested = data.length ? await prisma.lead.findMany({ where: { AND: [{ id: { in: data.map((lead) => lead.id) } }, WHATSAPP_INTERESTED] }, select: { id: true } }) : [];
    const interestedIds = new Set(interested.map((lead) => lead.id));
    const sheetIds = data.filter(lead => lead.source?.code === "GOOGLE_SHEETS_LPL").map(lead => lead.id);
    const dispositions = sheetIds.length
      ? await prisma.$queryRaw<{ id: string; status: string | null }[]>`
          SELECT id, import_data #>> '{lpl,status}' AS status FROM leads WHERE id = ANY(${sheetIds}::uuid[])`
      : [];
    const lplStatuses = new Map(dispositions.map(row => [row.id, row.status]));
    return {
      data: data.map((lead) => this.presentForRole({ ...lead, lplStatus: lplStatuses.get(lead.id), whatsappInterested: interestedIds.has(lead.id), calls: [] as never[] }, user.role)),
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  /**
   * Every lead the list shows for these filters - or, given leadIds, only those of the ticked leads the caller may see - in the list's order, for the Excel / CSV download. Read in batches that continue after the last lead (not by page number), so a large file never sits in
   * memory and a lead created meanwhile cannot make another one repeat or go missing.
   */
  async *exportBatches(user: AuthUser, { leadIds, ...filters }: LeadFilters & { leadIds?: string[] }, batchSize = EXPORT_BATCH): AsyncGenerator<ExportLead[]> {
    const listed = await this.buildListWhere(user, { page: 1, limit: batchSize, ...filters });
    const where: Prisma.LeadWhereInput = leadIds ? { AND: [listed, { id: { in: leadIds } }] } : listed;
    let after: Prisma.LeadWhereInput = {};
    for (;;) {
      const leads = await prisma.lead.findMany({ where: { AND: [where, after] }, select: LEAD_EXPORT_SELECT, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: batchSize });
      const last = leads.at(-1);
      if (!last) return;
      const interested = await prisma.lead.findMany({ where: { AND: [{ id: { in: leads.map((lead) => lead.id) } }, WHATSAPP_INTERESTED] }, select: { id: true } });
      const interestedIds = new Set(interested.map((lead) => lead.id));
      yield leads.map((lead) => ({ ...lead, whatsappInterested: interestedIds.has(lead.id) }));
      if (leads.length < batchSize) return;
      after = { OR: [{ createdAt: { lt: last.createdAt } }, { createdAt: last.createdAt, id: { gt: last.id } }] };
    }
  }

  /** Every lead the caller may see that matches the filter, as ids (for "select all in this segment" bulk actions). Bounded, so a runaway filter cannot load the whole table. */
  async resolveLeadIds(user: AuthUser, filter: LeadIdFilter | Partial<Omit<ListLeadsQuery, "page" | "limit">>): Promise<string[]> {
    const where = await this.buildListWhere(user, { page: 1, limit: 1, ...filter });
    const ids: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const rows = await prisma.lead.findMany({ where, select: { id: true }, orderBy: { id: "asc" }, take: 5000, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}) });
      ids.push(...rows.map((r) => r.id));
      if (ids.length > MAX_FILTER_ASSIGN) throw new ApiError(`More than ${MAX_FILTER_ASSIGN.toLocaleString("en-IN")} leads match. Narrow the filter.`, STATUS_CODES.BAD_REQUEST);
      if (rows.length < 5000) return ids;
      cursor = rows[rows.length - 1]!.id;
    }
  }

  /** Bulk assignment of everything a filter matches (e.g. a whole segment), in committed chunks. The round robin cursor is kept between chunks, so the spread stays even. */
  private async assignInChunks(ids: string[], run: (chunk: string[]) => Promise<{ assignedCount: number; unchangedCount?: number }>) {
    if (ids.length === 0) throw new ApiError("No leads match the selected filter", STATUS_CODES.BAD_REQUEST);
    let assignedCount = 0;
    let unchangedCount = 0;
    for (let i = 0; i < ids.length; i += ASSIGN_CHUNK) {
      try {
        const r = await run(ids.slice(i, i + ASSIGN_CHUNK));
        assignedCount += r.assignedCount;
        unchangedCount += r.unchangedCount ?? 0;
      } catch (error: any) {
        const done = assignedCount ? ` (${assignedCount.toLocaleString("en-IN")} of ${ids.length.toLocaleString("en-IN")} leads were already assigned)` : "";
        // Only the application's own refusal keeps its text. Anything else is passed on unchanged (so a database failure is still recognised) unless some leads were already assigned.
        if (error instanceof ApiError) throw new ApiError(`${error.message}${done}`, error.statusCode);
        if (!done) throw error;
        logger.error(`Bulk assignment stopped: ${error instanceof Error ? error.message.slice(0, 300) : "unknown"}`);
        throw new ApiError(publicMessage(`The assignment stopped because of an internal error${done}.`), STATUS_CODES.SERVER_ERROR);
      }
    }
    return { assignedCount, unchangedCount, matchedCount: ids.length };
  }

  async bulkAssignManagersByFilter(user: AuthUser, filter: LeadIdFilter, body: Omit<BulkAssignManagerBody, "leadIds">) {
    const ids = await this.resolveLeadIds(user, filter);
    return this.assignInChunks(ids, (chunk) => this.bulkAssignManagers(user.id, { ...body, leadIds: chunk }));
  }

  async bulkAssignSalespersonsByFilter(user: AuthUser, filter: LeadIdFilter, body: Omit<BulkAssignSalespersonBody, "leadIds">) {
    const ids = await this.resolveLeadIds(user, filter);
    return this.assignInChunks(ids, (chunk) => this.bulkAssignSalespersons(user.id, { ...body, leadIds: chunk }));
  }

  /** forDelete: leaves out the abandoned-cart and customer records that are listed only because they showed interest on WhatsApp, so a bulk delete never takes them. */
  private async buildListWhere(user: AuthUser, query: ListLeadsQuery, forDelete = false): Promise<Prisma.LeadWhereInput> {
    const where: Prisma.LeadWhereInput = { ...this.buildScopeWhere(user) };

    // Campaign segment and customer classification: two independent filters (a VIP customer in the "Diwali Mega Sale" segment matches both).
    if (query.segmentId) where.segments = { some: { segmentId: query.segmentId } };
    if (query.customerClass) where.customerClass = query.customerClass;
    if (query.workingStatus) {
      const status = query.workingStatus as Lead["workingStatus"];
      // A salesperson's NEW includes leads that are ASSIGNED underneath; they can't filter on ASSIGNED itself.
      where.workingStatus =
        user.role === Role.SALESPERSON && (status === "NEW" || status === "ASSIGNED") ? { in: ["NEW", "ASSIGNED"] } : status;
    }
    // AI Agent filter: leads the AI calling agency made a request about (ONLY), or the leads it did not touch (EXCLUDE). Independent of the human assignment filters above and below.
    const aiConditions = aiAgentWhere(query.aiAgent, query.aiAgentIntent);
    // every extra condition goes into ONE AND list, so the column filters, the AI filters and the search all apply together
    const and: Prisma.LeadWhereInput[] = [...aiConditions];
    // Which records belong in the Lead section: see lead.listing.ts, shared with the segment report.
    and.push(forDelete || query.lifecycleStage === "CUSTOMER" ? leadListEligibility(query.lifecycleStage) : IN_LEAD_LIST);
    if (query.sourceId) {
      // The WhatsApp source also finds leads who showed interest on WhatsApp but first came from somewhere else (they keep their own source).
      const source = await prisma.source.findUnique({ where: { id: query.sourceId }, select: { type: true } });
      and.push(source?.type === "WHATSAPP" ? { OR: [{ sourceId: query.sourceId }, WHATSAPP_INTERESTED] } : { sourceId: query.sourceId });
    }
    // Column filters: Lead (every word in first or last name), Contact (phone digits or e-mail), Priority, Created (inclusive IST days).
    const words = (query.name ?? "").split(/\s+/).filter(Boolean).slice(0, 6);
    for (const w of words) and.push({ OR: [{ firstName: { contains: w, mode: "insensitive" } }, { lastName: { contains: w, mode: "insensitive" } }] });
    const contact = (query.contact ?? "").trim();
    if (contact) {
      const digits = contact.replace(/\D/g, "");
      and.push({ OR: [{ email: { contains: contact, mode: "insensitive" } }, { mobile: { contains: contact, mode: "insensitive" } }, ...(digits.length >= 3 ? [{ normalizedMobile: { contains: digits } }] : [])] });
    }
    if (query.priority) where.priority = query.priority;
    const day = (d: string, plus = 0) => new Date(Date.parse(`${d}T00:00:00+05:30`) + plus * 86_400_000);
    if (query.createdFrom || query.createdTo) where.createdAt = { ...(query.createdFrom ? { gte: day(query.createdFrom) } : {}), ...(query.createdTo ? { lt: day(query.createdTo, 1) } : {}) };
    where.AND = and;

    if (query.assignment === "UNASSIGNED") {
      where.assignedManagerId = null;
    } else if (query.assignment === "ASSIGNED_TO_MANAGER") {
      where.assignedManagerId = { not: null };
      where.ownerId = null;
    } else if (query.assignment === "ASSIGNED_TO_SALESPERSON") {
      where.ownerId = { not: null };
    }

    // NONE = unassigned. The manager filter is the Admin's (a manager is already scoped to their own leads).
    if (user.role === Role.ADMIN && query.managerId) where.assignedManagerId = query.managerId === "NONE" ? null : query.managerId;
    if (user.role !== Role.SALESPERSON && query.salespersonId) where.ownerId = query.salespersonId === "NONE" ? null : query.salespersonId;
    // Today's daily bucket: leads put in the owner's bucket today that they have not worked yet.
    if (query.bucket === "TODAY") {
      where.bucketDate = bucketToday();
      where.bucketDoneAt = null;
    }

    if (query.search) {
      where.OR = [
        { firstName: { contains: query.search, mode: "insensitive" } },
        { lastName: { contains: query.search, mode: "insensitive" } },
        { mobile: { contains: query.search, mode: "insensitive" } },
        { email: { contains: query.search, mode: "insensitive" } },
        { leadNumber: { contains: query.search, mode: "insensitive" } },
      ];
    }

    return where;
  }

  /**
   * Today's daily-bucket status for every active salesperson on a manager's team. `remaining` is leads put in their bucket today that
   * they have not worked yet; `isEmpty` marks the reps the manager can top up with RINGING leads.
   */
  async getBucketSummary(managerId: string, kind: "LEAD" | "ABANDONED" = "LEAD") {
    const today = bucketToday();
    const team = await prisma.user.findMany({
      where: {
        role: Role.SALESPERSON,
        status: UserStatus.ACTIVE,
        OR: [{ reportingManagerId: managerId }, { groupMemberships: { some: { isActive: true, group: { managerId, status: "ACTIVE" } } } }],
      },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
    // Normal leads and abandoned-cart leads are separate queues, each with its own bucket.
    const queue: Prisma.LeadWhereInput = kind === "ABANDONED" ? { abandonments: { some: {} } } : { abandonments: { none: {} } };
    const [totals, done] = await Promise.all([
      prisma.lead.groupBy({ by: ["ownerId"], where: { ...queue, ownerId: { in: team.map((t) => t.id) }, bucketDate: today }, _count: { _all: true } }),
      prisma.lead.groupBy({ by: ["ownerId"], where: { ...queue, ownerId: { in: team.map((t) => t.id) }, bucketDate: today, bucketDoneAt: { not: null } }, _count: { _all: true } }),
    ]);
    const totalBy = new Map(totals.map((r) => [r.ownerId, r._count._all]));
    const doneBy = new Map(done.map((r) => [r.ownerId, r._count._all]));
    return team.map((member) => {
      const total = totalBy.get(member.id) ?? 0;
      const doneCount = doneBy.get(member.id) ?? 0;
      return { salespersonId: member.id, name: member.name, total, done: doneCount, remaining: total - doneCount, isEmpty: total - doneCount === 0 };
    });
  }

  private async getLeadOrThrow(id: string) {
    const lead = await prisma.lead.findUnique({ where: { id }, include: leadListInclude });
    if (!lead) throw new ApiError("Lead not found", STATUS_CODES.NOT_FOUND);
    return lead;
  }

  private assertAccess(user: AuthUser, lead: Lead): void {
    if (user.role === Role.MANAGER && lead.assignedManagerId !== user.id) {
      throw new ApiError("Lead not found", STATUS_CODES.NOT_FOUND);
    }
    if (user.role === Role.SALESPERSON && lead.ownerId !== user.id) {
      throw new ApiError("Lead not found", STATUS_CODES.NOT_FOUND);
    }
  }

  async getLeadById(user: AuthUser, id: string) {
    const lead = await this.getLeadOrThrow(id);
    this.assertAccess(user, lead);
    return this.presentForRole(lead, user.role);
  }

  async createLead(user: AuthUser, data: CreateLeadBody) {
    const normalizedMobile = normalizeMobile(data.mobile);
    const normalizedEmail = normalizeEmail(data.email);

    let assignedManagerId: string | null = null;
    let ownerId: string | null = null;
    let groupId: string | null = null;

    if (user.role === Role.MANAGER) {
      assignedManagerId = user.id;
    } else if (user.role === Role.SALESPERSON) {
      ownerId = user.id;
      const membership = await prisma.groupMember.findFirst({
        where: { userId: user.id, isActive: true },
        include: { group: true },
      });
      if (membership) {
        groupId = membership.groupId;
        assignedManagerId = membership.group.managerId;
      }
    }

    const lead = await this.createLeadWithUniqueNumber({
      firstName: data.firstName,
      lastName: data.lastName,
      mobile: data.mobile,
      normalizedMobile,
      email: data.email,
      normalizedEmail,
      requirement: data.requirement,
      location: data.location,
      sourceId: data.sourceId,
      interestedProductId: data.interestedProductId,
      priority: data.priority,
      assignedManagerId,
      ownerId,
      groupId,
    });

    await prisma.activity.create({
      data: {
        leadId: lead.id,
        actorId: user.id,
        type: ActivityType.LEAD_CREATED,
        title: "Lead created",
      },
    });

    return lead;
  }

  private async createLeadWithUniqueNumber(
    data: Omit<Prisma.LeadUncheckedCreateInput, "leadNumber">,
    client: TxClient | typeof prisma = prisma,
  ) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await client.lead.create({ data: { ...data, leadNumber: generateLeadNumber() } });
      } catch (error: any) {
        if (error?.code === "P2002" && attempt < 4) continue;
        throw error;
      }
    }
    throw new ApiError(publicMessage("Failed to generate a unique lead number"), STATUS_CODES.SERVER_ERROR);
  }

  async updateLead(user: AuthUser, id: string, data: UpdateLeadBody) {
    const lead = await this.getLeadOrThrow(id);
    this.assertAccess(user, lead);
    if (user.role === Role.SALESPERSON && data.workingStatus === "ASSIGNED") {
      throw new ApiError("Only a manager or admin can set a lead to Assigned", STATUS_CODES.FORBIDDEN);
    }
    // What this user currently sees; leaving it unchanged in the form must not overwrite the real status.
    const shownStatus = statusForRole(lead.workingStatus, user.role);

    const updateData: Prisma.LeadUpdateInput = {
      firstName: data.firstName,
      lastName: data.lastName,
      requirement: data.requirement,
      location: data.location,
      priority: data.priority,
    };

    if (data.mobile !== undefined) {
      updateData.mobile = data.mobile;
      updateData.normalizedMobile = normalizeMobile(data.mobile);
    }
    if (data.email !== undefined) {
      updateData.email = data.email;
      updateData.normalizedEmail = normalizeEmail(data.email);
    }
    if (data.sourceId !== undefined) updateData.source = { connect: { id: data.sourceId } };
    if (data.interestedProductId !== undefined) {
      updateData.interestedProduct = { connect: { id: data.interestedProductId } };
    }
    const statusChanged = data.workingStatus !== undefined && data.workingStatus !== shownStatus;
    if (statusChanged) updateData.workingStatus = data.workingStatus;

    // Call back / follow up always carry a reminder time: required when switching to one, and
    // accepted on its own to reschedule while the lead already has that status.
    const resultingStatus = statusChanged ? data.workingStatus! : lead.workingStatus;
    const isFollowUpStatus = resultingStatus === "CALL_BACK" || resultingStatus === "FOLLOW_UP";
    const followUpAt =
      isFollowUpStatus && (statusChanged || data.followUpAt)
        ? parseFollowUpAt(data.followUpAt, resultingStatus === "CALL_BACK" ? "call back" : "follow up")
        : null;

    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.lead.update({ where: { id }, data: updateData, include: leadListInclude });

      if (followUpAt) {
        await scheduleFollowUp(tx, {
          leadId: id,
          leadName: [row.firstName, row.lastName].filter(Boolean).join(" "),
          assignedToId: row.ownerId ?? user.id,
          actor: { id: user.id, role: user.role },
          type: resultingStatus === "CALL_BACK" ? TaskType.CALLBACK : TaskType.FOLLOW_UP,
          scheduledAt: followUpAt,
          note: data.note,
        });
      } else if (statusChanged) {
        // Moved on to another status - any reminder still pending on the lead has been dealt with.
        await completePendingFollowUps(tx, id);
      }

      await tx.activity.create({
        data: {
          leadId: id,
          actorId: user.id,
          type: statusChanged ? ActivityType.STATUS_CHANGE : ActivityType.LEAD_UPDATED,
          title: statusChanged ? `Status changed to ${data.workingStatus}` : "Lead updated",
        },
      });

      return row;
    });

    return this.presentForRole(updated, user.role);
  }

  // Hard-deletes a Lead AND every CRM-owned record that points at it, in one transaction. Previously
  // this refused to delete any lead with recorded history at all (activities/orders/calls/tasks/
  // interestedPeriods/abandonments/recoveryActions/assignments/communicationPreferences/
  // whatsAppCampaignRecipients all have an onDelete: Restrict FK to leads, so a bare `lead.delete`
  // would fail at the DB level for any of them) - by explicit instruction this is now a real cascade
  // delete instead of a block, run inside one `$transaction` so a failure partway through leaves
  // nothing partially deleted.
  //
  // Deletion order matters: children before parents, so no FK is ever violated mid-transaction.
  //   1. Order's own children (OrderItem/Payment/Shipment - each onDelete: Restrict on orderId)
  //   2. WhatsAppMessage/WhatsAppAutomationRun matched by leadId OR orderId (both nullable FKs that
  //      default to onDelete: SetNull, but a null-leadId/orphaned-orderId row would just be silently
  //      orphaned history with no owner - explicitly deleted instead, never left behind)
  //   3. WhatsAppCampaignRecipient, WhatsAppConversation (both leadId: Restrict, not required to be
  //      empty by the old blocker check - WhatsAppConversation in particular was MISSING from it
  //      entirely, a real gap: a lead with a conversation row but no messages could previously reach
  //      `lead.delete` and fail with a raw, un-actionable Postgres FK error)
  //   4. RecoveryAction (references Abandonment too) then Abandonment
  //   5. Activity (onDelete: Restrict - the one FK that would otherwise always block the final delete),
  //      Call, InterestedLeadPeriod, LeadAssignment, CommunicationPreference, Task
  //   6. Order itself
  //   7. Lead itself
  //
  // What this never touches: Shopify and Shiprocket. Order/Payment/Shipment rows deleted here are the
  // CRM's own local mirror/link of an external record (identified by externalId) - deleting them only
  // removes the CRM's own copy and its link to this lead. No Shopify or Shiprocket API call is made
  // anywhere in this function, so the real order/shipment on those platforms is completely unaffected;
  // only the CRM stops knowing about it.
  /**
   * Deletes one lead and its own working history (calls, tasks, notes, messages, assignments...). A lead that has ORDERS is never deleted: its orders, items, payments and shipments are business records that must
   * stay, and the customer they belong to must stay with them. The caller gets a 409 saying how many orders block it (same rule as the bulk delete, which skips such leads).
   */
  async deleteLead(user: AuthUser, id: string): Promise<{ id: string }> {
    await this.getLeadById(user, id); // same RBAC scope + 404 as every other single-lead action

    const orders = await prisma.order.count({ where: { leadId: id } });
    if (orders > 0) {
      throw new ApiError(`This lead has ${orders} order${orders === 1 ? "" : "s"}, so it cannot be deleted. Orders, payments and shipments are kept for the records, together with the customer they belong to.`, STATUS_CODES.CONFLICT, { orders });
    }

    await prisma.$transaction(async (tx) => {
      await this.purgeLeadDependents(tx, [id]);

      // re-checked inside the transaction: an order created a moment ago still blocks the delete (and rolls the history deletes above back)
      const removed = await tx.lead.deleteMany({ where: { id, orders: { none: {} } } });
      if (removed.count === 0) throw new ApiError("This lead has orders, so it cannot be deleted.", STATUS_CODES.CONFLICT);
    });

    return { id };
  }

  // ---------- Bulk deletion ----------
  // Only leads WITHOUT orders are deleted: an order (with its items, payments and shipments) and the customer record behind it are never removed by a bulk action. Leads that have orders are counted and reported as skipped.
  // Admin only (route), and the caller's own scope is applied again here. The selection is either explicit ids (the page being viewed) or a filter (every lead matching it, across all pages).

  private async bulkDeleteWhere(user: AuthUser, sel: { leadIds?: string[]; filter?: LeadIdFilter; all?: true }): Promise<{ all: Prisma.LeadWhereInput; deletable: Prisma.LeadWhereInput }> {
    // all: every lead the Leads page lists for this caller (no filter at all); a filter / ids narrow it
    const all: Prisma.LeadWhereInput = sel.all
      ? await this.buildListWhere(user, { page: 1, limit: 1 }, true)
      : sel.filter
      ? await this.buildListWhere(user, { page: 1, limit: 1, ...sel.filter }, true)
      : { AND: [this.buildScopeWhere(user), { id: { in: sel.leadIds ?? [] }, abandonments: { none: {} } }] };
    return { all, deletable: { AND: [all, { orders: { none: {} } }] } };
  }

  /** What a bulk delete would do right now: how many leads match, how many can be deleted, and how many are kept because they have orders. */
  async previewBulkDelete(user: AuthUser, sel: { leadIds?: string[]; filter?: LeadIdFilter; all?: true }) {
    const { all, deletable } = await this.bulkDeleteWhere(user, sel);
    const [matched, deletableCount] = await Promise.all([prisma.lead.count({ where: all }), prisma.lead.count({ where: deletable })]);
    return { matched, deletable: deletableCount, skippedWithOrders: matched - deletableCount };
  }

  /**
   * Deletes in committed chunks until the time budget is used, then reports what is left: the caller repeats the call (continuation) until done. A first call must carry the exact number the user confirmed;
   * if the real number differs (leads were added, assigned away or already deleted since the preview) nothing is deleted and the user is asked to review again.
   */
  async bulkDeleteLeads(user: AuthUser, body: { leadIds?: string[]; filter?: LeadIdFilter; all?: true; expectedCount: number; continuation?: boolean }, budgetMs = 40_000) {
    const { all, deletable } = await this.bulkDeleteWhere(user, body);
    {
      const count = await prisma.lead.count({ where: deletable });
      // a first call must match exactly; a continuation may only find FEWER than were confirmed (some are already gone), never more
      if (body.continuation ? count > body.expectedCount : count !== body.expectedCount) throw new ApiError("The number of leads changed (" + count.toLocaleString("en-IN") + " can be deleted now, you confirmed " + body.expectedCount.toLocaleString("en-IN") + "). Review the selection and try again.", STATUS_CODES.CONFLICT);
      if (count === 0 && !body.continuation) throw new ApiError("None of the selected leads can be deleted (leads with orders are kept)", STATUS_CODES.BAD_REQUEST);
    }
    const started = Date.now();
    let deleted = 0;
    while (Date.now() - started < budgetMs) {
      const chunk = (await prisma.lead.findMany({ where: deletable, select: { id: true }, orderBy: { id: "asc" }, take: BULK_DELETE_CHUNK })).map((l) => l.id);
      if (chunk.length === 0) break;
      deleted += await this.deleteLeadsWithoutOrders(chunk);
    }
    const [remaining, matched] = await Promise.all([prisma.lead.count({ where: deletable }), prisma.lead.count({ where: all })]);
    logger.info("Bulk lead delete by " + user.id + ": " + deleted + " deleted this call, " + remaining + " left");
    return { deleted, remaining, skippedWithOrders: matched - remaining, done: remaining === 0 };
  }

  /**
   * Removes everything that hangs off these leads, CHILDREN BEFORE PARENTS (the database refuses to delete a row that another row still points at):
   *   call_recordings, call_transcripts -> calls          whatsapp_message_user_states -> whatsapp_messages          recovery_actions -> abandonments
   * Orders are deliberately NOT here: callers only pass leads that have none. Must run inside the caller's transaction, so a failure part-way rolls the whole chunk back and leaves every lead in it exactly as it was.
   */
  private async purgeLeadDependents(tx: Prisma.TransactionClient, ids: string[]): Promise<void> {
    const calls = { call: { leadId: { in: ids } } };
    await tx.callRecording.deleteMany({ where: calls });
    await tx.callTranscript.deleteMany({ where: calls });
    const abandonmentIds = (await tx.abandonment.findMany({ where: { leadId: { in: ids } }, select: { id: true } })).map((a) => a.id);
    await tx.recoveryAction.deleteMany({ where: { OR: [{ leadId: { in: ids } }, ...(abandonmentIds.length > 0 ? [{ abandonmentId: { in: abandonmentIds } }] : [])] } });
    await tx.call.deleteMany({ where: { leadId: { in: ids } } });
    await tx.whatsAppMessageUserState.deleteMany({ where: { message: { leadId: { in: ids } } } });
    await tx.whatsAppMessage.deleteMany({ where: { leadId: { in: ids } } });
    await tx.whatsAppAutomationRun.deleteMany({ where: { leadId: { in: ids } } });
    await tx.whatsAppCampaignRecipient.deleteMany({ where: { leadId: { in: ids } } });
    await tx.whatsAppConversation.deleteMany({ where: { leadId: { in: ids } } });
    await tx.abandonment.deleteMany({ where: { leadId: { in: ids } } });
    await tx.activity.deleteMany({ where: { leadId: { in: ids } } });
    await tx.interestedLeadPeriod.deleteMany({ where: { leadId: { in: ids } } });
    await tx.leadAssignment.deleteMany({ where: { leadId: { in: ids } } });
    await keepOptOutsOfDeletedLeads(tx, ids);
    await tx.communicationPreference.deleteMany({ where: { leadId: { in: ids } } });
    await tx.task.deleteMany({ where: { leadId: { in: ids } } });
  }

  /** One transaction for a chunk. The lead's own history (calls, tasks, messages, assignments, ...) goes with it, exactly as for a single delete; orders are never touched (callers pass only leads that have none). */
  private async deleteLeadsWithoutOrders(ids: string[]): Promise<number> {
    return prisma.$transaction(
      async (tx) => {
        await this.purgeLeadDependents(tx, ids);
        // re-check inside the transaction: a lead that got an order a moment ago is kept
        const r = await tx.lead.deleteMany({ where: { id: { in: ids }, orders: { none: {} } } });
        return r.count;
      },
      { timeout: 60_000, maxWait: 15_000 },
    );
  }

  async getAssignmentHistory(user: AuthUser, id: string) {
    await this.getLeadById(user, id);
    return prisma.leadAssignment.findMany({
      where: { leadId: id },
      orderBy: { assignedAt: "desc" },
      include: {
        user: { select: { id: true, name: true, role: true } },
        assignedBy: { select: { id: true, name: true, role: true } },
        group: { select: { id: true, name: true } },
      },
    });
  }

  // ---------- Assignment engine ----------

  // Bulk-assigns a batch of leads to managers in as few round trips as possible.
  // `assignments` may pair different leads with different managers (round robin) or
  // all leads with the same manager (manual) — either way this stays O(distinct
  // managers) queries instead of O(leads), which is what kept the interactive
  // transaction under Prisma's 5s timeout for anything more than a couple of leads.
  private async bulkAssignLeadsToManager(
    tx: TxClient,
    assignments: { lead: Lead; manager: User }[],
    assignedById: string | null,
    method: typeof AssignmentType.MANUAL | typeof AssignmentType.ROUND_ROBIN,
  ): Promise<void> {
    const now = new Date();
    const leadIds = assignments.map((a) => a.lead.id);

    await tx.leadAssignment.updateMany({
      where: { leadId: { in: leadIds }, isCurrent: true },
      data: { isCurrent: false, unassignedAt: now },
    });

    const freshByManager = new Map<string, string[]>();
    const reassignByManager = new Map<string, string[]>();
    const assignmentRows: Prisma.LeadAssignmentCreateManyInput[] = [];
    const activityRows: Prisma.ActivityCreateManyInput[] = [];

    for (const { lead, manager } of assignments) {
      const isReassignment = lead.assignedManagerId !== null && lead.assignedManagerId !== manager.id;
      const bucket = isReassignment ? reassignByManager : freshByManager;
      const ids = bucket.get(manager.id) ?? [];
      ids.push(lead.id);
      bucket.set(manager.id, ids);

      const assignmentId = randomUUID();
      assignmentRows.push({
        id: assignmentId,
        leadId: lead.id,
        userId: manager.id,
        assignmentType: isReassignment ? AssignmentType.REASSIGNMENT : method,
        assignedById,
        assignedAt: now,
        isCurrent: true,
      });
      activityRows.push({
        leadId: lead.id,
        actorId: assignedById,
        type: isReassignment ? ActivityType.REASSIGNMENT : ActivityType.ASSIGNMENT,
        referenceType: "LeadAssignment",
        referenceId: assignmentId,
        title: `${isReassignment ? "Reassigned" : "Assigned"} to manager ${manager.name}`,
        description: `Method: ${method}`,
      });
    }

    for (const [managerId, ids] of freshByManager) {
      await tx.lead.updateMany({ where: { id: { in: ids } }, data: { assignedManagerId: managerId } });
    }
    for (const [managerId, ids] of reassignByManager) {
      await tx.lead.updateMany({
        where: { id: { in: ids } },
        data: { assignedManagerId: managerId, ownerId: null, groupId: null },
      });
    }

    await tx.leadAssignment.createMany({ data: assignmentRows });
    await tx.activity.createMany({ data: activityRows });
  }

  // Same batching strategy as bulkAssignLeadsToManager, for Manager -> Salesperson assignment.
  async bulkAssignLeadsToSalesperson(
    tx: TxClient,
    assignments: { lead: Pick<Lead, "id" | "ownerId" | "workingStatus">; salesperson: Pick<User, "id" | "name">; groupId: string | null }[],
    assignedById: string | null,
    method: typeof AssignmentType.MANUAL | typeof AssignmentType.ROUND_ROBIN | "LPL",
    now = new Date(),
    bucketDate = bucketToday(now),
  ): Promise<void> {
    const leadIds = assignments.map((a) => a.lead.id);

    await tx.leadAssignment.updateMany({
      where: { leadId: { in: leadIds }, isCurrent: true },
      data: { isCurrent: false, unassignedAt: now },
    });

    const bySalesperson = new Map<string, { ids: string[]; groupId: string | null }>();
    const newLeadIds: string[] = [];
    const assignmentRows: Prisma.LeadAssignmentCreateManyInput[] = [];
    const activityRows: Prisma.ActivityCreateManyInput[] = [];

    for (const { lead, salesperson, groupId } of assignments) {
      const isReassignment = lead.ownerId !== null && lead.ownerId !== salesperson.id;
      const bucket = bySalesperson.get(salesperson.id) ?? { ids: [], groupId };
      bucket.ids.push(lead.id);
      bySalesperson.set(salesperson.id, bucket);
      if (lead.workingStatus === "NEW") newLeadIds.push(lead.id);

      const assignmentId = randomUUID();
      assignmentRows.push({
        id: assignmentId,
        leadId: lead.id,
        userId: salesperson.id,
        groupId,
        assignmentType: isReassignment ? AssignmentType.REASSIGNMENT : method === "LPL" ? AssignmentType.MANUAL : method,
        assignedById,
        assignedAt: now,
        isCurrent: true,
      });
      activityRows.push({
        leadId: lead.id,
        actorId: assignedById,
        type: isReassignment ? ActivityType.REASSIGNMENT : ActivityType.ASSIGNMENT,
        referenceType: "LeadAssignment",
        referenceId: assignmentId,
        ...(method === "LPL" && { metadata: { method, workingStatus: lead.workingStatus } }),
        title: `${isReassignment ? "Reassigned" : "Assigned"} to salesperson ${salesperson.name}`,
        description: `Method: ${method}`,
      });
    }

    for (const [salespersonId, { ids, groupId }] of bySalesperson) {
      await tx.lead.updateMany({ where: { id: { in: ids } }, data: { ownerId: salespersonId, groupId, bucketDate, bucketDoneAt: null } });
    }
    if (newLeadIds.length) {
      await tx.lead.updateMany({ where: { id: { in: newLeadIds } }, data: { workingStatus: "ASSIGNED" } });
    }

    await tx.leadAssignment.createMany({ data: assignmentRows });
    await tx.activity.createMany({ data: activityRows });
  }

  private async fetchLeadsOrThrow(tx: TxClient, leadIds: string[]) {
    const leads = await tx.lead.findMany({ where: { id: { in: leadIds } } });
    if (leads.length !== leadIds.length) {
      throw new ApiError("One or more leads not found", STATUS_CODES.NOT_FOUND);
    }
    return leads;
  }

  async bulkAssignManagers(adminId: string, body: BulkAssignManagerBody) {
    if (body.method === "MANUAL") {
      const manager = await prisma.user.findUnique({ where: { id: body.managerId! } });
      if (!manager || manager.role !== Role.MANAGER || manager.status !== UserStatus.ACTIVE) {
        throw new ApiError("Invalid or inactive manager", STATUS_CODES.BAD_REQUEST);
      }
      return prisma.$transaction(
        async (tx) => {
          const leads = await this.fetchLeadsOrThrow(tx, body.leadIds);
          await this.bulkAssignLeadsToManager(
            tx,
            leads.map((lead) => ({ lead, manager })),
            adminId,
            AssignmentType.MANUAL,
          );
          return { assignedCount: leads.length };
        },
        { timeout: 20000, maxWait: 10000 },
      );
    }

    const managers = await prisma.user.findMany({
      where: { id: { in: body.managerIds! }, role: Role.MANAGER, status: UserStatus.ACTIVE },
    });
    if (managers.length !== body.managerIds!.length) {
      throw new ApiError("One or more managers are invalid or inactive", STATUS_CODES.BAD_REQUEST);
    }
    const orderedManagers = body.managerIds!.map((id) => managers.find((m) => m.id === id)!);

    return prisma.$transaction(
      async (tx) => {
        const cursorRows = await tx.$queryRaw<{ id: string; lastAssignedManagerId: string | null }[]>`
        SELECT id, last_assigned_manager_id AS "lastAssignedManagerId"
        FROM manager_assignment_round_robin
        LIMIT 1
        FOR UPDATE
      `;

        let cursor = cursorRows[0];
        if (!cursor) {
          const created = await tx.managerAssignmentRoundRobin.create({ data: {} });
          cursor = { id: created.id, lastAssignedManagerId: created.lastAssignedManagerId };
        }

        const managerIds = orderedManagers.map((m) => m.id);
        let position = 0;
        if (cursor.lastAssignedManagerId) {
          const idx = managerIds.indexOf(cursor.lastAssignedManagerId);
          position = idx === -1 ? 0 : (idx + 1) % managerIds.length;
        }

        const leads = await this.fetchLeadsOrThrow(tx, body.leadIds);
        const assignments = leads.map((lead) => ({ lead, manager: orderedManagers[position++ % managerIds.length]! }));
        const lastUsedManagerId = assignments.length ? assignments[assignments.length - 1]!.manager.id : cursor.lastAssignedManagerId;

        await this.bulkAssignLeadsToManager(tx, assignments, adminId, AssignmentType.ROUND_ROBIN);

        await tx.managerAssignmentRoundRobin.update({
          where: { id: cursor.id },
          data: { lastAssignedManagerId: lastUsedManagerId },
        });

        return { assignedCount: leads.length };
      },
      { timeout: 20000, maxWait: 10000 },
    );
  }

  // Resolves a salesperson id to whoever this manager is allowed to assign leads
  // to: anyone reporting to them (self-added, or admin-assigned), whether or not
  // they've been placed in a group yet. If they're an active member of one of
  // this manager's groups, the lead inherits that group; otherwise it's assigned
  // with no group (groupId is nullable on Lead precisely for this case).
  private async resolveTeamMember(managerId: string, salespersonId: string) {
    const membership = await prisma.groupMember.findFirst({
      where: { userId: salespersonId, isActive: true, group: { managerId, status: "ACTIVE" } },
      include: { user: true },
    });
    if (membership) {
      if (membership.user.role !== Role.SALESPERSON || membership.user.status !== UserStatus.ACTIVE) {
        throw new ApiError("Salesperson is not part of your team", STATUS_CODES.BAD_REQUEST);
      }
      return { user: membership.user, groupId: membership.groupId as string | null };
    }

    const salesperson = await prisma.user.findUnique({ where: { id: salespersonId } });
    if (
      !salesperson ||
      salesperson.role !== Role.SALESPERSON ||
      salesperson.status !== UserStatus.ACTIVE ||
      salesperson.reportingManagerId !== managerId
    ) {
      throw new ApiError("Salesperson is not part of your team", STATUS_CODES.BAD_REQUEST);
    }
    return { user: salesperson, groupId: null as string | null };
  }

  /**
   * Admin / HR assigning (or reassigning) leads straight to a telecaller. One transaction: the lead rows are locked (in id order, so two concurrent assignments of the same leads queue
   * up instead of interleaving or deadlocking), a lead that already belongs to that telecaller is left alone (no duplicate history row), and any failure rolls the whole batch back.
   * A lead nobody manages yet follows the telecaller's team manager (so that manager sees it); an existing manager is never changed.
   */
  /**
   * ADMIN: assign leads straight to one active salesperson, whoever their manager is. Independent of the manager: the lead's assignedManagerId is NEVER changed here (and assigning a manager never changes the salesperson).
   * Leads already owned by this salesperson are left alone (no duplicate history row) and counted as unchanged; the rows are locked so two overlapping requests cannot both assign the same lead.
   */
  async bulkAssignSalespersonsAsAdmin(adminId: string, body: { leadIds: string[]; salespersonId: string }) {
    const salesperson = await prisma.user.findUnique({ where: { id: body.salespersonId } });
    if (!salesperson || salesperson.role !== Role.SALESPERSON || salesperson.status !== UserStatus.ACTIVE) throw new ApiError("Invalid or inactive salesperson", STATUS_CODES.BAD_REQUEST);
    const membership = await prisma.groupMember.findFirst({ where: { userId: salesperson.id, isActive: true, group: { status: "ACTIVE" } }, select: { groupId: true } });
    const leadIds = [...new Set(body.leadIds)].sort();
    return prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM leads WHERE id = ANY(${leadIds}::uuid[]) ORDER BY id FOR UPDATE`;
        const leads = await this.fetchLeadsOrThrow(tx, leadIds);
        const toAssign = leads.filter((lead) => lead.ownerId !== salesperson.id);
        if (toAssign.length > 0) await this.bulkAssignLeadsToSalesperson(tx, toAssign.map((lead) => ({ lead, salesperson, groupId: membership?.groupId ?? null })), adminId, AssignmentType.MANUAL);
        return { assignedCount: toAssign.length, unchangedCount: leads.length - toAssign.length };
      },
      { timeout: 20000, maxWait: 10000 },
    );
  }

  async bulkAssignSalespersonsAsAdminByFilter(user: AuthUser, filter: LeadIdFilter, salespersonId: string) {
    const ids = await this.resolveLeadIds(user, filter);
    return this.assignInChunks(ids, (chunk) => this.bulkAssignSalespersonsAsAdmin(user.id, { leadIds: chunk, salespersonId }));
  }

  async bulkAssignSalespersonsByStaff(actorId: string, body: { leadIds: string[]; salespersonId: string }, db: Pick<typeof prisma, "$transaction" | "user" | "groupMember"> = prisma) {
    const salesperson = await db.user.findUnique({ where: { id: body.salespersonId } });
    if (!salesperson || salesperson.role !== Role.SALESPERSON || salesperson.status !== UserStatus.ACTIVE) {
      throw new ApiError("Invalid or inactive telecaller", STATUS_CODES.BAD_REQUEST);
    }
    const membership = await db.groupMember.findFirst({ where: { userId: salesperson.id, isActive: true, group: { status: "ACTIVE" } }, select: { groupId: true, group: { select: { managerId: true } } } });
    const groupId = membership?.groupId ?? null;
    const teamManagerId = membership?.group.managerId ?? salesperson.reportingManagerId ?? null;
    const leadIds = [...new Set(body.leadIds)].sort();

    return db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM leads WHERE id = ANY(${leadIds}::uuid[]) ORDER BY id FOR UPDATE`;
        const leads = await this.fetchLeadsOrThrow(tx, leadIds);
        const toAssign = leads.filter((lead) => lead.ownerId !== salesperson.id);
        if (toAssign.length > 0) {
          await this.bulkAssignLeadsToSalesperson(tx, toAssign.map((lead) => ({ lead, salesperson, groupId })), actorId, AssignmentType.MANUAL);
          const unmanaged = toAssign.filter((lead) => !lead.assignedManagerId).map((lead) => lead.id);
          if (teamManagerId && unmanaged.length > 0) await tx.lead.updateMany({ where: { id: { in: unmanaged } }, data: { assignedManagerId: teamManagerId } });
        }
        return { assignedCount: toAssign.length, unchangedCount: leads.length - toAssign.length };
      },
      { timeout: 20000, maxWait: 10000 },
    );
  }

  /**
   * Applies a ready-made plan (which lead goes to which telecaller) in ONE transaction: either every assignment is saved or none is, and the lead rows are locked in id order so two
   * concurrent assignments of the same leads queue up. Used by the abandoned-leads bulk assign for both Manual (several telecallers, each lead its own) and Round Robin.
   * A manager may only assign leads assigned to them, to people on their team. Admin / HR may assign any lead to any active telecaller (a lead nobody manages follows the telecaller's team manager).
   * A lead that already belongs to the chosen telecaller is left alone (no duplicate history row) and counted as unchanged. Assignment history is written exactly as for every other assignment.
   */
  async bulkAssignPlanned(
    actor: { id: string; role: Role },
    plan: { leadId: string; salespersonId: string; type?: typeof AssignmentType.MANUAL | typeof AssignmentType.ROUND_ROBIN }[],
    type: typeof AssignmentType.MANUAL | typeof AssignmentType.ROUND_ROBIN,
    db: Pick<typeof prisma, "$transaction" | "user" | "groupMember"> = prisma,
  ) {
    if (plan.length === 0) throw new ApiError("Nothing to assign: choose a telecaller for at least one lead", STATUS_CODES.BAD_REQUEST);
    const leadIds = [...new Set(plan.map((p) => p.leadId))].sort();
    if (leadIds.length !== plan.length) throw new ApiError("A lead appears more than once in the assignment", STATUS_CODES.BAD_REQUEST);
    const isManager = actor.role === Role.MANAGER;

    // Everyone the plan names is validated up front, before anything is written.
    const people = new Map<string, { user: User; groupId: string | null; teamManagerId: string | null }>();
    for (const salespersonId of new Set(plan.map((p) => p.salespersonId))) {
      if (isManager) {
        const member = await this.resolveTeamMember(actor.id, salespersonId);
        people.set(salespersonId, { user: member.user, groupId: member.groupId, teamManagerId: actor.id });
      } else {
        const user = await db.user.findUnique({ where: { id: salespersonId } });
        if (!user || user.role !== Role.SALESPERSON || user.status !== UserStatus.ACTIVE) throw new ApiError("Invalid or inactive telecaller", STATUS_CODES.BAD_REQUEST);
        const membership = await db.groupMember.findFirst({ where: { userId: user.id, isActive: true, group: { status: "ACTIVE" } }, select: { groupId: true, group: { select: { managerId: true } } } });
        people.set(salespersonId, { user, groupId: membership?.groupId ?? null, teamManagerId: membership?.group.managerId ?? user.reportingManagerId ?? null });
      }
    }

    return db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM leads WHERE id = ANY(${leadIds}::uuid[]) ORDER BY id FOR UPDATE`;
        const leads = await this.fetchLeadsOrThrow(tx, leadIds);
        if (isManager && leads.some((lead) => lead.assignedManagerId !== actor.id)) throw new ApiError("One or more leads are not assigned to you", STATUS_CODES.FORBIDDEN);
        const byId = new Map(leads.map((lead) => [lead.id, lead]));
        const perSalesperson = new Map<string, { salespersonId: string; name: string; assignedCount: number; unchangedCount: number }>();
        const toAssign: { lead: Lead; salesperson: User; groupId: string | null; type: typeof AssignmentType.MANUAL | typeof AssignmentType.ROUND_ROBIN }[] = [];
        for (const { leadId, salespersonId, type: entryType } of plan) {
          const target = people.get(salespersonId)!;
          const row = perSalesperson.get(salespersonId) ?? { salespersonId, name: target.user.name, assignedCount: 0, unchangedCount: 0 };
          perSalesperson.set(salespersonId, row);
          const lead = byId.get(leadId)!;
          if (lead.ownerId === salespersonId) row.unchangedCount++;
          else {
            row.assignedCount++;
            toAssign.push({ lead, salesperson: target.user, groupId: target.groupId, type: entryType ?? type });
          }
        }
        if (toAssign.length > 0) {
          // leads of one pool share one method; a plan made of several pools may mix round robin and manual, which the history records per lead
          for (const method of [AssignmentType.ROUND_ROBIN, AssignmentType.MANUAL] as const) {
            const part = toAssign.filter((x) => x.type === method);
            if (part.length) await this.bulkAssignLeadsToSalesperson(tx, part, actor.id, method);
          }
          if (!isManager) {
            // A lead nobody manages yet follows the telecaller's team manager; an existing manager is never changed.
            const unmanagedByManager = new Map<string, string[]>();
            for (const { lead, salesperson } of toAssign) {
              const manager = people.get(salesperson.id)!.teamManagerId;
              if (manager && !lead.assignedManagerId) unmanagedByManager.set(manager, [...(unmanagedByManager.get(manager) ?? []), lead.id]);
            }
            for (const [managerId, ids] of unmanagedByManager) await tx.lead.updateMany({ where: { id: { in: ids } }, data: { assignedManagerId: managerId } });
          }
        }
        const rows = [...perSalesperson.values()];
        return { assignedCount: rows.reduce((n, r) => n + r.assignedCount, 0), unchangedCount: rows.reduce((n, r) => n + r.unchangedCount, 0), perSalesperson: rows };
      },
      { timeout: 60000, maxWait: 10000 },
    );
  }

  getAssignmentJob(user: AuthUser, id: string) {
    const j = getAssignJob(id, user.id);
    if (!j) throw new ApiError("Assignment not found (it may have finished long ago, or the server restarted). Check the leads' owners, then run it again if needed - leads already assigned are skipped.", STATUS_CODES.NOT_FOUND);
    return { id: j.id, status: j.status, total: j.total, processed: j.processed, assignedCount: j.assignedCount, unchangedCount: j.unchangedCount, error: j.error };
  }

  /**
   * "Assign telecallers" (Leads page): one or more GROUPS (a status category, or the leads the user ticked), each with its own telecallers and its own mode (round robin or manual counts).
   * `apply: false` only returns the distribution the user is asked to confirm; `apply: true` saves every group in ONE transaction (bulkAssignPlanned), so either all of it is saved or none.
   * The leads of each group are the ones the caller may see (their lead scope), in id order, so the previewed split is exactly the saved one. `expectedTotal` is the size the user previewed:
   * when the leads changed since (another admin moved or imported some), nothing is saved and the user is asked to preview again.
   */
  async planTelecallerAssignment(user: AuthUser, groups: AssignPlanGroupBody[], apply: boolean) {
    if (groups.length === 0 || groups.length > MAX_PLAN_GROUPS) throw new ApiError(`Choose between 1 and ${MAX_PLAN_GROUPS} groups`, STATUS_CODES.BAD_REQUEST);
    const seen = new Set<string>();
    const plan: PlannedLead[] = [];
    const summaries: { label: string; total: number; mode: string; distribution: { salespersonId: string; name: string; count: number }[] }[] = [];
    const allPeople = [...new Set(groups.flatMap((g) => g.salespersonIds))];
    const people = await prisma.user.findMany({ where: { id: { in: allPeople }, role: Role.SALESPERSON, status: UserStatus.ACTIVE }, select: { id: true, name: true } });
    const names = new Map(people.map((p) => [p.id, p.name]));
    if (allPeople.some((id) => !names.has(id))) throw new ApiError("Invalid or inactive telecaller", STATUS_CODES.BAD_REQUEST);
    // a Manager may only use their own team: refused here too, so the preview never promises what the confirmation would reject
    if (user.role === Role.MANAGER) for (const id of allPeople) await this.resolveTeamMember(user.id, id);

    for (const [index, group] of groups.entries()) {
      let ids: string[];
      if (group.filter) ids = await this.resolveLeadIds(user, group.filter);
      else {
        const wanted = [...new Set(group.leadIds ?? [])];
        const visible = await prisma.lead.findMany({ where: { AND: [this.buildScopeWhere(user), { id: { in: wanted } }] }, select: { id: true }, orderBy: { id: "asc" } });
        if (visible.length !== wanted.length) throw new ApiError("Some selected leads are no longer available to you. Refresh the list and select again.", STATUS_CODES.CONFLICT);
        ids = visible.map((v) => v.id);
      }
      ids = ids.filter((id) => !seen.has(id));
      if (group.expectedTotal !== undefined && group.expectedTotal !== ids.length) throw new ApiError(`The leads changed since the preview (${group.expectedTotal} then, ${ids.length} now). Preview again.`, STATUS_CODES.CONFLICT);
      let groupPlan: PlannedLead[];
      try {
        groupPlan = planGroup(group, ids);
      } catch (error) {
        if (error instanceof AssignPlanError) throw new ApiError(`${groups.length > 1 ? `${group.label ?? `Group ${index + 1}`}: ` : ""}${error.message}`, STATUS_CODES.BAD_REQUEST);
        throw error;
      }
      for (const p of groupPlan) seen.add(p.leadId);
      plan.push(...groupPlan);
      summaries.push({ label: group.label ?? `Group ${index + 1}`, total: ids.length, mode: group.mode, distribution: distribution(groupPlan, group.salespersonIds).map((d) => ({ ...d, name: names.get(d.salespersonId) ?? "" })) });
    }
    if (plan.length > MAX_PLAN_LEADS) throw new ApiError(`At most ${MAX_PLAN_LEADS.toLocaleString("en-IN")} leads can be assigned at once. Narrow the selection.`, STATUS_CODES.BAD_REQUEST);
    if (!apply) return { applied: false as const, total: plan.length, groups: summaries };
    const entries = plan.map((p) => ({ leadId: p.leadId, salespersonId: p.salespersonId, type: p.type === "ROUND_ROBIN" ? AssignmentType.ROUND_ROBIN : AssignmentType.MANUAL }));
    if (entries.length > ASSIGN_SYNC_LIMIT) {
      if (hasRunningJob(user.id)) throw new ApiError("An assignment you started is still running. Wait for it to finish.", STATUS_CODES.CONFLICT);
      // big save: chunked background job (each chunk is its own transaction, locks its leads in id order); the page polls getAssignmentJob
      const job = startAssignJob(user.id, entries, (chunk) => this.bulkAssignPlanned(user, chunk, AssignmentType.MANUAL));
      return { applied: false as const, job: { id: job.id, status: job.status, total: job.total, processed: 0, assignedCount: 0, unchangedCount: 0, error: null as string | null }, total: plan.length, groups: summaries };
    }
    const result = await this.bulkAssignPlanned(user, entries, AssignmentType.MANUAL);
    return { applied: true as const, total: plan.length, groups: summaries, assignedCount: result.assignedCount, unchangedCount: result.unchangedCount };
  }

  /**
   * Plans (and optionally applies) ONE group over leads the CALLER has already resolved and scoped (the Abandoned Leads page resolves its own filters). Same rules as planTelecallerAssignment:
   * only active telecallers (a manager: their own team), `expectedTotal` guards against the pool changing since the preview, a big save becomes a chunked job. Already-owned leads are skipped
   * (retry-safe); leads owned by someone else are REASSIGNED (previous assignment closed, new one recorded by bulkAssignPlanned).
   */
  async planResolvedLeads(user: AuthUser, leadIds: string[], group: PlanGroupInput, apply: boolean, expectedTotal?: number) {
    const ids = [...new Set(leadIds)].sort();
    const people = await prisma.user.findMany({ where: { id: { in: group.salespersonIds }, role: Role.SALESPERSON, status: UserStatus.ACTIVE }, select: { id: true, name: true } });
    const names = new Map(people.map((p) => [p.id, p.name]));
    if (group.salespersonIds.some((id) => !names.has(id))) throw new ApiError("Invalid or inactive telecaller", STATUS_CODES.BAD_REQUEST);
    if (user.role === Role.MANAGER) for (const id of group.salespersonIds) await this.resolveTeamMember(user.id, id);
    if (expectedTotal !== undefined && expectedTotal !== ids.length) throw new ApiError(`The leads changed since the preview (${expectedTotal} then, ${ids.length} now). Preview again.`, STATUS_CODES.CONFLICT);
    let plan: PlannedLead[];
    try {
      plan = planGroup(group, ids);
    } catch (error) {
      if (error instanceof AssignPlanError) throw new ApiError(error.message, STATUS_CODES.BAD_REQUEST);
      throw error;
    }
    if (plan.length > MAX_PLAN_LEADS) throw new ApiError(`At most ${MAX_PLAN_LEADS.toLocaleString("en-IN")} leads can be assigned at once. Narrow the selection.`, STATUS_CODES.BAD_REQUEST);
    const groups = [{ label: "Selection", total: ids.length, mode: group.mode, distribution: distribution(plan, group.salespersonIds).map((d) => ({ ...d, name: names.get(d.salespersonId) ?? "" })) }];
    if (!apply) return { applied: false as const, total: plan.length, groups };
    const entries = plan.map((p) => ({ leadId: p.leadId, salespersonId: p.salespersonId, type: p.type === "ROUND_ROBIN" ? AssignmentType.ROUND_ROBIN : AssignmentType.MANUAL }));
    if (entries.length > ASSIGN_SYNC_LIMIT) {
      if (hasRunningJob(user.id)) throw new ApiError("An assignment you started is still running. Wait for it to finish.", STATUS_CODES.CONFLICT);
      const job = startAssignJob(user.id, entries, (chunk) => this.bulkAssignPlanned(user, chunk, AssignmentType.MANUAL));
      return { applied: false as const, job: { id: job.id, status: job.status, total: job.total, processed: 0, assignedCount: 0, unchangedCount: 0, error: null as string | null }, total: plan.length, groups };
    }
    const result = await this.bulkAssignPlanned(user, entries, AssignmentType.MANUAL);
    return { applied: true as const, total: plan.length, groups, assignedCount: result.assignedCount, unchangedCount: result.unchangedCount };
  }

  async bulkAssignSalespersons(managerId: string, body: BulkAssignSalespersonBody) {
    if (body.method === "MANUAL") {
      const { user: salesperson, groupId } = await this.resolveTeamMember(managerId, body.salespersonId!);

      return prisma.$transaction(
        async (tx) => {
          const leads = await this.fetchLeadsOrThrow(tx, body.leadIds);
          if (leads.some((lead) => lead.assignedManagerId !== managerId)) {
            throw new ApiError("One or more leads are not assigned to you", STATUS_CODES.FORBIDDEN);
          }
          await this.bulkAssignLeadsToSalesperson(
            tx,
            leads.map((lead) => ({ lead, salesperson, groupId })),
            managerId,
            AssignmentType.MANUAL,
          );
          return { assignedCount: leads.length };
        },
        { timeout: 20000, maxWait: 10000 },
      );
    }

    const resolvedMembers = await Promise.all(
      body.salespersonIds!.map((id) => this.resolveTeamMember(managerId, id)),
    );
    const groupBySalesperson = new Map(resolvedMembers.map((m) => [m.user.id, m.groupId]));
    const orderedSalespeople = resolvedMembers.map((m) => m.user);

    return prisma.$transaction(
      async (tx) => {
        const cursorRows = await tx.$queryRaw<{ id: string; lastAssignedSalespersonId: string | null }[]>`
        SELECT id, last_assigned_salesperson_id AS "lastAssignedSalespersonId"
        FROM salesperson_assignment_round_robin
        WHERE manager_id = ${managerId}::uuid
        FOR UPDATE
      `;

        let cursor = cursorRows[0];
        if (!cursor) {
          const created = await tx.salespersonAssignmentRoundRobin.create({ data: { managerId } });
          cursor = { id: created.id, lastAssignedSalespersonId: created.lastAssignedSalespersonId };
        }

        const salespersonIds = orderedSalespeople.map((s) => s.id);
        let position = 0;
        if (cursor.lastAssignedSalespersonId) {
          const idx = salespersonIds.indexOf(cursor.lastAssignedSalespersonId);
          position = idx === -1 ? 0 : (idx + 1) % salespersonIds.length;
        }

        const leads = await this.fetchLeadsOrThrow(tx, body.leadIds);
        if (leads.some((lead) => lead.assignedManagerId !== managerId)) {
          throw new ApiError("One or more leads are not assigned to you", STATUS_CODES.FORBIDDEN);
        }

        const assignments = leads.map((lead) => {
          const salesperson = orderedSalespeople[position++ % salespersonIds.length]!;
          return { lead, salesperson, groupId: groupBySalesperson.get(salesperson.id)! };
        });
        const lastUsedSalespersonId = assignments.length
          ? assignments[assignments.length - 1]!.salesperson.id
          : cursor.lastAssignedSalespersonId;

        await this.bulkAssignLeadsToSalesperson(tx, assignments, managerId, AssignmentType.ROUND_ROBIN);

        await tx.salespersonAssignmentRoundRobin.update({
          where: { id: cursor.id },
          data: { lastAssignedSalespersonId: lastUsedSalespersonId },
        });

        return { assignedCount: leads.length };
      },
      { timeout: 20000, maxWait: 10000 },
    );
  }

  // Admin-only bulk status change (e.g. cleaning up test leads without touching the database
  // directly). Unlike updateLead, this sets the real workingStatus unconditionally for every
  // selected lead - there's no "shown status" role view to reconcile against since only ADMIN can
  // call it. One followUpAt, if given, applies to every lead moved to CALL_BACK/FOLLOW_UP; each
  // lead's own owner (falling back to the admin) gets the reminder, same as the single-lead path.
  async bulkUpdateStatus(user: AuthUser, body: BulkUpdateStatusBody) {
    const isFollowUpStatus = body.workingStatus === "CALL_BACK" || body.workingStatus === "FOLLOW_UP";
    const followUpAt = isFollowUpStatus ? parseFollowUpAt(body.followUpAt, body.workingStatus === "CALL_BACK" ? "call back" : "follow up") : null;

    return prisma.$transaction(
      async (tx) => {
        const leads = await this.fetchLeadsOrThrow(tx, body.leadIds);

        await tx.lead.updateMany({ where: { id: { in: body.leadIds } }, data: { workingStatus: body.workingStatus } });

        for (const lead of leads) {
          if (followUpAt) {
            await scheduleFollowUp(tx, {
              leadId: lead.id,
              leadName: [lead.firstName, lead.lastName].filter(Boolean).join(" "),
              assignedToId: lead.ownerId ?? user.id,
              actor: { id: user.id, role: user.role },
              type: body.workingStatus === "CALL_BACK" ? TaskType.CALLBACK : TaskType.FOLLOW_UP,
              scheduledAt: followUpAt,
            });
          } else {
            await completePendingFollowUps(tx, lead.id);
          }
        }

        await tx.activity.createMany({
          data: leads.map((lead) => ({
            leadId: lead.id,
            actorId: user.id,
            type: ActivityType.STATUS_CHANGE,
            title: `Status changed to ${body.workingStatus}`,
          })),
        });

        return { updatedCount: leads.length };
      },
      { timeout: 20000, maxWait: 10000 },
    );
  }

  // ---------- Auto-assignment (abandoned leads) ----------
  // Same round-robin engine as bulkAssignManagers/bulkAssignSalespersons above, triggered by the
  // ingesting processor (e.g. shiprocket.abandonment.processor.ts) instead of an admin/manager
  // request. The only differences: the manager-stage pool is "every ACTIVE manager the admin has
  // opted in via ManagerAutoAssignTarget" (the salesperson-stage pool is still "every ACTIVE
  // salesperson under that manager" - no per-salesperson opt-in yet), it acts on one lead at a time,
  // and assignedById is null (system-triggered) rather than a real user id -
  // LeadAssignment.assignedById/Activity.actorId are both nullable precisely for this. Each toggle
  // (ManagerAutoAssignConfig, SalespersonAutoAssignConfig) is read fresh on every call - a single
  // indexed row read costs nothing extra inside a transaction that's already doing real writes, so
  // there's no need to cache or invalidate it.

  /** No-ops (leaving the lead unassigned, same as if auto-assign were off) when the config row is
   *  missing/disabled, the lead already has a manager, or there are no active managers to pick from. */
  async autoAssignManagerForLead(tx: TxClient, lead: Lead): Promise<Lead> {
    if (lead.assignedManagerId) return lead;

    const config = await tx.managerAutoAssignConfig.findFirst({ select: { enabled: true } });
    if (!config?.enabled) return lead;

    const managers = await tx.user.findMany({
      where: { role: Role.MANAGER, status: UserStatus.ACTIVE, managerAutoAssignTarget: { isNot: null } },
      orderBy: { id: "asc" },
    });
    if (managers.length === 0) return lead;

    const cursorRows = await tx.$queryRaw<{ id: string; lastAssignedManagerId: string | null }[]>`
      SELECT id, last_assigned_manager_id AS "lastAssignedManagerId"
      FROM manager_assignment_round_robin
      LIMIT 1
      FOR UPDATE
    `;
    let cursor = cursorRows[0];
    if (!cursor) {
      const created = await tx.managerAssignmentRoundRobin.create({ data: {} });
      cursor = { id: created.id, lastAssignedManagerId: created.lastAssignedManagerId };
    }

    const managerIds = managers.map((m) => m.id);
    let position = 0;
    if (cursor.lastAssignedManagerId) {
      const idx = managerIds.indexOf(cursor.lastAssignedManagerId);
      position = idx === -1 ? 0 : (idx + 1) % managerIds.length;
    }
    const manager = managers[position]!;

    await this.bulkAssignLeadsToManager(tx, [{ lead, manager }], null, AssignmentType.ROUND_ROBIN);
    await tx.managerAssignmentRoundRobin.update({ where: { id: cursor.id }, data: { lastAssignedManagerId: manager.id } });

    return { ...lead, assignedManagerId: manager.id };
  }

  /** Same guard shape as autoAssignManagerForLead: no-ops when the lead has no manager yet, already
   *  has an owner, that manager's own toggle is off, or that manager has no active salespeople. */
  async autoAssignSalespersonForLead(tx: TxClient, lead: Lead): Promise<void> {
    if (!lead.assignedManagerId || lead.ownerId) return;

    const config = await tx.salespersonAutoAssignConfig.findUnique({
      where: { managerId: lead.assignedManagerId },
      select: { enabled: true },
    });
    if (!config?.enabled) return;

    // Only salespeople who are present right now: an open WorkSession (endedAt null) means they are
    // logged in and heartbeating; logout or a stale timeout closes it. Absent ones are skipped.
    const activeWhere = { role: Role.SALESPERSON, status: UserStatus.ACTIVE, reportingManagerId: lead.assignedManagerId };
    let salespeople = await tx.user.findMany({ where: { ...activeWhere, workSessions: { some: { endedAt: null } } }, orderBy: { id: "asc" } });
    // Off-hours: nobody under this manager is clocked in (evening / night / before the first clock-in), so
    // the lead goes round-robin to every active salesperson instead of waiting for the manager. The manager
    // moves the absent people's untouched leads to present people the next morning (redistributeAbsentLeads).
    // The same per-manager cursor is used; indexOf falls back to 0 when the last owner is not in this list.
    if (salespeople.length === 0) salespeople = await tx.user.findMany({ where: activeWhere, orderBy: { id: "asc" } });
    if (salespeople.length === 0) return;

    const cursorRows = await tx.$queryRaw<{ id: string; lastAssignedSalespersonId: string | null }[]>`
      SELECT id, last_assigned_salesperson_id AS "lastAssignedSalespersonId"
      FROM salesperson_assignment_round_robin
      WHERE manager_id = ${lead.assignedManagerId}::uuid
      FOR UPDATE
    `;
    let cursor = cursorRows[0];
    if (!cursor) {
      const created = await tx.salespersonAssignmentRoundRobin.create({ data: { managerId: lead.assignedManagerId } });
      cursor = { id: created.id, lastAssignedSalespersonId: created.lastAssignedSalespersonId };
    }

    const salespersonIds = salespeople.map((s) => s.id);
    let position = 0;
    if (cursor.lastAssignedSalespersonId) {
      const idx = salespersonIds.indexOf(cursor.lastAssignedSalespersonId);
      position = idx === -1 ? 0 : (idx + 1) % salespersonIds.length;
    }
    const salesperson = salespeople[position]!;

    // Same "inherit an active group under this manager, else no group" resolution resolveTeamMember
    // uses for manual assignment - a salesperson not yet placed in a group can still be auto-assigned.
    const membership = await tx.groupMember.findFirst({
      where: { userId: salesperson.id, isActive: true, group: { managerId: lead.assignedManagerId, status: "ACTIVE" } },
      select: { groupId: true },
    });
    const groupId = membership?.groupId ?? null;

    await this.bulkAssignLeadsToSalesperson(tx, [{ lead, salesperson, groupId }], null, AssignmentType.ROUND_ROBIN);
    await tx.salespersonAssignmentRoundRobin.update({ where: { id: cursor.id }, data: { lastAssignedSalespersonId: salesperson.id } });
  }

  /** Assigns a lead to a specific salesperson chosen by a routing rule (not round-robin, not a manual click) - same bookkeeping
   *  as every other assignment (LeadAssignment row, current-owner flip, Activity), group inherited from that salesperson's manager.
   *  A no-op when the lead already has an owner: a rule never takes a lead away from someone. */
  async assignToSalespersonByRule(tx: TxClient, lead: Lead, salesperson: User, ruleDescription: string): Promise<boolean> {
    if (lead.ownerId) return false;
    const managerId = salesperson.reportingManagerId;
    const membership = managerId
      ? await tx.groupMember.findFirst({ where: { userId: salesperson.id, isActive: true, group: { managerId, status: "ACTIVE" } }, select: { groupId: true } })
      : null;
    await this.bulkAssignLeadsToSalesperson(tx, [{ lead, salesperson, groupId: membership?.groupId ?? null }], null, AssignmentType.MANUAL);
    await tx.activity.create({ data: { leadId: lead.id, type: ActivityType.ASSIGNMENT, referenceType: "Lead", referenceId: lead.id, title: `Routed to ${salesperson.name} by product routing`, description: ruleDescription } });
    return true;
  }

  /** A manager who uploads abandoned leads keeps them (same rule as the normal CSV import): hands the lead to that manager unless it already has one. */
  async assignAbandonedLeadToManager(tx: TxClient, lead: Lead, managerId: string): Promise<Lead> {
    if (lead.assignedManagerId) return lead;
    const manager = await tx.user.findUniqueOrThrow({ where: { id: managerId } });
    await this.bulkAssignLeadsToManager(tx, [{ lead, manager }], managerId, AssignmentType.MANUAL);
    return { ...lead, assignedManagerId: manager.id };
  }

  /**
   * 24/7 round-robin over the configured abandoned-lead pool. Safe to call any number of times for the same lead (webhook retries, polling, the sweep): the pool-state row is locked FIRST, then the lead is
   * re-read, so two concurrent calls are serialised and the second sees the owner the first set and does nothing. A lead that already has an owner is never touched. Pool members who are disabled or missing
   * are logged and skipped (never created, never assigned to). The cursor is stored in the same transaction as the assignment, so it survives restarts and never advances without an assignment.
   */
  async autoAssignAbandonedFromPool(tx: TxClient, lead: Lead): Promise<{ assigned: boolean; reason: string; userId?: string }> {
    // 1. Deploy-order safety: if the table does not exist yet (code deployed before the migration) this is a clean "pool disabled" - a failing statement here would abort the whole transaction and take the
    //    existing manager / salesperson auto-assign down with it. to_regclass never raises.
    const exists = await tx.$queryRaw<{ t: string | null }[]>`SELECT to_regclass('abandoned_pool_state')::text AS t`;
    if (!exists[0]?.t) return { assigned: false, reason: "pool disabled" };
    // 2. Plain read first: while the pool is off (or never configured) NO row lock is taken, so the existing flow is not serialised behind it.
    const peek = await tx.$queryRaw<{ enabled: boolean }[]>`SELECT enabled FROM abandoned_pool_state ORDER BY id LIMIT 1`;
    if (!peek[0]?.enabled) return { assigned: false, reason: "pool disabled" };
    // 3. Only now lock the state row (serialises every instance, webhook, import and sweep), and re-check under the lock.
    const rows = await tx.$queryRaw<{ id: string; enabled: boolean; lastAssignedUserId: string | null }[]>`
      SELECT id, enabled, last_assigned_user_id AS "lastAssignedUserId" FROM abandoned_pool_state ORDER BY id LIMIT 1 FOR UPDATE
    `;
    const state = rows[0];
    if (!state || !state.enabled) return { assigned: false, reason: "pool disabled" };

    const fresh = await tx.lead.findUnique({ where: { id: lead.id } });
    if (!fresh) return { assigned: false, reason: "lead not found" };
    if (fresh.ownerId) return { assigned: false, reason: "already owned" };
    if (fresh.workingStatus === "DEACTIVATED") return { assigned: false, reason: "lead deactivated" };

    const members = await tx.abandonedPoolMember.findMany({ orderBy: [{ position: "asc" }, { id: "asc" }] });
    const users = await tx.user.findMany({ where: { id: { in: members.map((m) => m.userId) } } });
    const byId = new Map(users.map((u) => [u.id, u]));
    const eligible = members.flatMap((m) => {
      const u = byId.get(m.userId);
      return u && u.role === Role.SALESPERSON && u.status === UserStatus.ACTIVE ? [u] : [];
    });
    if (eligible.length < members.length) {
      logger.warn(`abandoned_pool skipped_members=${members.filter((m) => !eligible.some((u) => u.id === m.userId)).map((m) => m.userId).join(",")} reason=disabled_or_missing`);
    }
    const salesperson = nextPoolMember(eligible, state.lastAssignedUserId);
    if (!salesperson) return { assigned: false, reason: "no eligible pool member" };

    let current = fresh;
    const managerId = salesperson.reportingManagerId;
    if (!current.assignedManagerId && managerId) {
      const manager = await tx.user.findUnique({ where: { id: managerId } });
      if (manager && manager.role === Role.MANAGER && manager.status === UserStatus.ACTIVE) {
        await this.bulkAssignLeadsToManager(tx, [{ lead: current, manager }], null, AssignmentType.ROUND_ROBIN);
        current = { ...current, assignedManagerId: manager.id };
      }
    }
    const membership = current.assignedManagerId
      ? await tx.groupMember.findFirst({ where: { userId: salesperson.id, isActive: true, group: { managerId: current.assignedManagerId, status: "ACTIVE" } }, select: { groupId: true } })
      : null;
    await this.bulkAssignLeadsToSalesperson(tx, [{ lead: current, salesperson, groupId: membership?.groupId ?? null }], null, AssignmentType.ROUND_ROBIN);
    await tx.abandonedPoolState.update({ where: { id: state.id }, data: { lastAssignedUserId: salesperson.id } });
    return { assigned: true, reason: "assigned", userId: salesperson.id };
  }

  /** Entry point for a newly-created abandoned lead: tries the manager stage, then (whether a
   *  manager was just assigned or already present) the salesperson stage. Each stage's own toggle
   *  decides whether anything actually happens - safe to call unconditionally. */
  async autoAssignAbandonedLead(tx: TxClient, lead: Lead): Promise<void> {
    const withManager = await this.autoAssignManagerForLead(tx, lead);
    await this.autoAssignSalespersonForLead(tx, withManager);
    // The fixed pool is only a last resort now (it ignores attendance, so it must not take leads from the present-people rule above); it no-ops when off or when the lead already has an owner.
    await this.autoAssignAbandonedFromPool(tx, withManager);
  }

  // ---------- CSV import ----------

  async previewImport(user: AuthUser, file: Express.Multer.File, columnMapping: Record<string, string>) {
    const rawRows: Record<string, string>[] = parse(file.buffer, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });

    const parsedRows: ParsedImportRow[] = [];
    const errorRows: ImportRowError[] = [];
    const seenMobiles = new Set<string>();
    const seenEmails = new Set<string>();

    const mapped = rawRows.map((row) => {
      const out: Record<string, string> = {};
      for (const [csvColumn, crmField] of Object.entries(columnMapping)) {
        if (row[csvColumn] !== undefined) out[crmField] = row[csvColumn];
      }
      return out;
    });

    const candidateMobiles = mapped.map((r) => normalizeMobile(r.mobile)).filter((v): v is string => Boolean(v));
    const candidateEmails = mapped.map((r) => normalizeEmail(r.email)).filter((v): v is string => Boolean(v));

    const orConditions: Prisma.LeadWhereInput[] = [];
    if (candidateMobiles.length) orConditions.push({ normalizedMobile: { in: candidateMobiles } });
    if (candidateEmails.length) orConditions.push({ normalizedEmail: { in: candidateEmails } });

    const existing = orConditions.length
      ? await prisma.lead.findMany({
          where: { OR: orConditions },
          select: { normalizedMobile: true, normalizedEmail: true },
        })
      : [];
    const existingMobiles = new Set(existing.map((e) => e.normalizedMobile).filter(Boolean) as string[]);
    const existingEmails = new Set(existing.map((e) => e.normalizedEmail).filter(Boolean) as string[]);

    mapped.forEach((row, index) => {
      const rowNumber = index + 2; // account for header row
      const firstName = row.firstName?.trim();
      const normalizedMobile = normalizeMobile(row.mobile);
      const normalizedEmail = normalizeEmail(row.email);

      if (!firstName) {
        errorRows.push({ row: rowNumber, reason: "Missing firstName" });
        return;
      }
      if (!normalizedMobile && !normalizedEmail) {
        errorRows.push({ row: rowNumber, reason: "Missing both mobile and email" });
        return;
      }

      const isDuplicate =
        (normalizedMobile && (existingMobiles.has(normalizedMobile) || seenMobiles.has(normalizedMobile))) ||
        (normalizedEmail && (existingEmails.has(normalizedEmail) || seenEmails.has(normalizedEmail)));

      if (isDuplicate) {
        errorRows.push({ row: rowNumber, reason: "Duplicate mobile/email" });
        return;
      }

      if (normalizedMobile) seenMobiles.add(normalizedMobile);
      if (normalizedEmail) seenEmails.add(normalizedEmail);

      parsedRows.push({
        firstName,
        lastName: row.lastName?.trim() || undefined,
        mobile: row.mobile?.trim() || undefined,
        normalizedMobile: normalizedMobile ?? undefined,
        email: row.email?.trim() || undefined,
        normalizedEmail: normalizedEmail ?? undefined,
        requirement: row.requirement?.trim() || undefined,
        location: row.location?.trim() || undefined,
        sourceName: row.sourceName?.trim() || undefined,
      });
    });

    const duplicateRows = errorRows.filter((e) => e.reason === "Duplicate mobile/email").length;
    const invalidRows = errorRows.length - duplicateRows;

    const batch = await prisma.leadImportBatch.create({
      data: {
        fileName: file.originalname,
        uploadedById: user.id,
        status: ImportBatchStatus.DRAFT,
        totalRows: rawRows.length,
        validRows: parsedRows.length,
        duplicateRows,
        invalidRows,
        columnMapping,
        parsedRows: parsedRows as unknown as Prisma.InputJsonValue,
        errorRows: errorRows as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      batchId: batch.id,
      totalRows: batch.totalRows,
      validRows: batch.validRows,
      duplicateRows: batch.duplicateRows,
      invalidRows: batch.invalidRows,
      sampleErrors: errorRows.slice(0, 20),
    };
  }

  // A manager may only act on their own import batches — not an admin's or another
  // manager's. Reported as 404 (not 403) so batch existence isn't leaked cross-account.
  private assertBatchOwnership(user: AuthUser, batch: { uploadedById: string }): void {
    if (user.role === Role.MANAGER && batch.uploadedById !== user.id) {
      throw new ApiError("Import batch not found", STATUS_CODES.NOT_FOUND);
    }
  }

  async confirmImport(user: AuthUser, batchId: string) {
    const batch = await prisma.leadImportBatch.findUnique({ where: { id: batchId } });
    if (!batch || isAbandonedImportBatch(batch.columnMapping)) throw new ApiError("Import batch not found", STATUS_CODES.NOT_FOUND);
    this.assertBatchOwnership(user, batch);
    if (batch.status !== ImportBatchStatus.DRAFT) {
      throw new ApiError("Import batch already processed", STATUS_CODES.CONFLICT);
    }

    const rows = (batch.parsedRows as unknown as ParsedImportRow[]) ?? [];
    if (rows.length === 0) {
      throw new ApiError("No valid rows to import", STATUS_CODES.BAD_REQUEST);
    }

    // Resolve every distinct source name up front (outside any transaction) so the
    // per-row work inside the transaction is pure inserts with no network round trips
    // to look up/upsert sources — that per-row upsert was what pushed large imports
    // past Prisma's 5s interactive-transaction timeout.
    const sourceCache = new Map<string, string>();
    const distinctSourceNames = new Set(rows.map((r) => r.sourceName?.trim() || "CSV Import"));
    for (const sourceName of distinctSourceNames) {
      const source = await prisma.source.upsert({
        where: { code: sourceName.toUpperCase().replace(/\s+/g, "_") },
        update: {},
        create: { name: sourceName, code: sourceName.toUpperCase().replace(/\s+/g, "_") },
      });
      sourceCache.set(sourceName, source.id);
    }

    const chunkSize = 200;
    let createdCount = 0;
    const usedLeadNumbers = new Set<string>();

    // A manager who imports leads keeps them — the lead lands assigned to
    // that manager immediately instead of sitting in Admin's unassigned pool.
    // Admin still sees every lead regardless (ADMIN has unrestricted scope),
    // and the "via {uploadedBy}" source-column note still reflects who brought it in.
    const isManagerImport = user.role === Role.MANAGER;

    const uniqueLeadNumber = (): string => {
      let leadNumber = generateLeadNumber();
      while (usedLeadNumbers.has(leadNumber)) leadNumber = generateLeadNumber();
      usedLeadNumbers.add(leadNumber);
      return leadNumber;
    };

    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize);
      const leadRows = chunk.map((row) => ({
        id: randomUUID(),
        leadNumber: uniqueLeadNumber(),
        firstName: row.firstName,
        lastName: row.lastName,
        mobile: row.mobile,
        normalizedMobile: row.normalizedMobile,
        email: row.email,
        normalizedEmail: row.normalizedEmail,
        requirement: row.requirement,
        location: row.location,
        sourceId: sourceCache.get(row.sourceName?.trim() || "CSV Import"),
        importBatchId: batch.id,
        assignedManagerId: isManagerImport ? user.id : undefined,
      }));

      await prisma.$transaction(
        async (tx) => {
          await tx.lead.createMany({ data: leadRows });
          await tx.activity.createMany({
            data: leadRows.map((lead) => ({
              leadId: lead.id,
              type: ActivityType.LEAD_CREATED,
              referenceType: "LeadImportBatch",
              referenceId: batch.id,
              title: "Lead created via CSV import",
            })),
          });

          if (isManagerImport) {
            const now = new Date();
            await tx.leadAssignment.createMany({
              data: leadRows.map((lead) => ({
                id: randomUUID(),
                leadId: lead.id,
                userId: user.id,
                assignmentType: AssignmentType.MANUAL,
                assignedById: user.id,
                assignedAt: now,
                isCurrent: true,
              })),
            });
            await tx.activity.createMany({
              data: leadRows.map((lead) => ({
                leadId: lead.id,
                actorId: user.id,
                type: ActivityType.ASSIGNMENT,
                referenceType: "LeadImportBatch",
                referenceId: batch.id,
                title: "Auto-assigned to importing manager",
                description: "Method: CSV_IMPORT",
              })),
            });
          }
        },
        { timeout: 30000, maxWait: 10000 },
      );
      createdCount += leadRows.length;
    }

    await prisma.leadImportBatch.update({
      where: { id: batch.id },
      data: { status: ImportBatchStatus.COMMITTED, committedAt: new Date(), parsedRows: Prisma.DbNull },
    });

    return { batchId: batch.id, createdCount };
  }

  async getImportBatch(user: AuthUser, batchId: string) {
    const batch = await prisma.leadImportBatch.findUnique({
      where: { id: batchId },
      select: {
        id: true,
        fileName: true,
        status: true,
        totalRows: true,
        validRows: true,
        duplicateRows: true,
        invalidRows: true,
        errorRows: true,
        createdAt: true,
        committedAt: true,
        uploadedById: true,
        columnMapping: true,
      },
    });
    if (!batch || isAbandonedImportBatch(batch.columnMapping)) throw new ApiError("Import batch not found", STATUS_CODES.NOT_FOUND);
    this.assertBatchOwnership(user, batch);
    const { uploadedById: _uploadedById, columnMapping: _columnMapping, ...publicBatch } = batch;
    return publicBatch;
  }

  // Used by the integrations module for webhook-originated leads (Meta/Shopify), which
  // have no `user` actor and so skip the interactive createLead() owner/manager
  // assignment logic — leads land unassigned and surface via the existing
  // assignment=UNASSIGNED lead filter for admins/managers to pick up.
  async createLeadFromSource(
    sourceId: string,
    data: {
      firstName: string;
      lastName?: string;
      mobile?: string;
      email?: string;
      requirement?: string;
      location?: string;
    },
    activityTitle: string,
    // Defaults to the global client; a caller already inside its own transaction passes it so these
    // writes see that caller's uncommitted rows (e.g. a Source it just created).
    client: TxClient | typeof prisma = prisma,
  ) {
    const normalizedMobile = normalizeMobile(data.mobile);
    const normalizedEmail = normalizeEmail(data.email);

    // A single external customer can hit this path repeatedly over their lifecycle
    // (e.g. Shopify's separate create/update webhooks). Dedup on normalized
    // mobile/email so a later, more-complete event enriches the existing lead
    // instead of spawning a duplicate.
    const existing =
      normalizedMobile || normalizedEmail
        ? await client.lead.findFirst({
            where: {
              sourceId,
              OR: [
                ...(normalizedMobile ? [{ normalizedMobile }] : []),
                ...(normalizedEmail ? [{ normalizedEmail }] : []),
              ],
            },
          })
        : null;

    if (existing) {
      const lead = await client.lead.update({
        where: { id: existing.id },
        data: {
          firstName: data.firstName || existing.firstName,
          lastName: data.lastName ?? existing.lastName,
          mobile: data.mobile ?? existing.mobile,
          normalizedMobile: normalizedMobile ?? existing.normalizedMobile,
          email: data.email ?? existing.email,
          normalizedEmail: normalizedEmail ?? existing.normalizedEmail,
          location: data.location ?? existing.location,
        },
      });

      await client.activity.create({
        data: {
          leadId: lead.id,
          type: ActivityType.LEAD_UPDATED,
          referenceType: "Source",
          referenceId: sourceId,
          title: `Lead updated via ${activityTitle.replace("Lead created via ", "")}`,
        },
      });

      return lead;
    }

    const lead = await this.createLeadWithUniqueNumber({
      firstName: data.firstName,
      lastName: data.lastName,
      mobile: data.mobile,
      normalizedMobile,
      email: data.email,
      normalizedEmail,
      requirement: data.requirement,
      location: data.location,
      sourceId,
    }, client);

    await client.activity.create({
      data: {
        leadId: lead.id,
        type: ActivityType.LEAD_CREATED,
        referenceType: "Source",
        referenceId: sourceId,
        title: activityTitle,
      },
    });

    return lead;
  }
}

export default LeadService;
