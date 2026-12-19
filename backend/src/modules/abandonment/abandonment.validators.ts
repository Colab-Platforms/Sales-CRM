import { z } from "zod";
import { validateSchema } from "@/utils/validate.js";
import { AbandonmentStatus, AbandonmentType, LeadWorkingStatus, RecoveryActionStatus, RecoveryActionType } from "../../../generated/prisma/enums.js";
import { parseItemKeys } from "./abandonment.items.js";
import type {
  AbandonmentAssignPlanBody,
  BulkAssignManagerBody,
  BulkAssignSalespersonBody,
  BulkUpdateLeadStatusBody,
  CreateRecoveryActionBody,
  ListAbandonmentsQuery,
  UpdateAbandonmentStatusBody,
} from "./abandonment.types.js";

// Same set lead.validators.ts's workingStatusEnum allows - excludes DEACTIVATED, which isn't a
// status a user picks directly.
const leadWorkingStatusEnum = z.enum(["NEW", "ASSIGNED", "RINGING", "BUSY", "CALL_BACK", "FOLLOW_UP", "SWITCHED_OFF", "DND", "NOT_REACHABLE", "INTERESTED", "NOT_INTERESTED", "CONVERTED", "CATALOG_SENT"]);

const idParams = z.object({ id: z.uuid({ error: "Invalid abandonment id" }) });
const leadIdParams = z.object({ leadId: z.uuid({ error: "Invalid lead id" }) });

// `?status=` from an unset filter is treated the same as absent - same convention as shiprocket.validators.ts.
const optional = <T extends z.ZodType>(schema: T) => z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

const assignmentEnum = z.enum(["UNASSIGNED", "ASSIGNED_TO_MANAGER", "ASSIGNED_TO_SALESPERSON", "UNASSIGNED_TELECALLER"]);

// The distribution dashboard: the period defaults to today.
const distributionQuerySchema = z.object({ dateRange: optional(z.enum(["today", "yesterday", "all"], { error: "dateRange must be today, yesterday or all" })).default("today") });
const ingestionQuerySchema = z.object({ period: optional(z.enum(["today", "yesterday", "all"], { error: "period must be today, yesterday or all" })).default("today") });
export const validateIngestionQuery = (query: unknown) => validateSchema<{ period: "today" | "yesterday" | "all" }>(ingestionQuerySchema, query);

const reconcileBodySchema = z.object({
  sinceHours: z.coerce.number({ error: "sinceHours must be a number" }).int().min(1, "sinceHours must be 1 or more").max(168, "sinceHours must be 168 (7 days) or less").optional(),
  limit: z.coerce.number({ error: "limit must be a number" }).int().min(1, "limit must be 1 or more").max(200, "limit must be 200 or less").optional(),
});
export const validateReconcileBody = (body: unknown) => validateSchema<{ sinceHours?: number; limit?: number }>(reconcileBodySchema, body ?? {});

export const validateDistributionQuery = (query: unknown) => validateSchema<{ dateRange: "today" | "yesterday" | "all" }>(distributionQuerySchema, query);

const listQuerySchema = z
  .object({
    page: z.coerce.number({ error: "page must be a number" }).int().min(1, "page must be 1 or more").default(1),
    pageSize: z.coerce.number({ error: "pageSize must be a number" }).int().min(1, "pageSize must be between 1 and 100").max(100, "pageSize must be between 1 and 100").default(20),
    search: optional(z.string().trim().max(100, "search must be 100 characters or fewer")),
    status: optional(z.enum(AbandonmentStatus, { error: "Invalid abandonment status" })),
    type: optional(z.enum(AbandonmentType, { error: "Invalid abandonment type" })),
    dateFrom: optional(z.iso.datetime({ offset: true, error: "dateFrom must be an ISO date-time" }).transform((v) => new Date(v))),
    dateTo: optional(z.iso.datetime({ offset: true, error: "dateTo must be an ISO date-time" }).transform((v) => new Date(v))),
    // Calendar-day shortcut computed by the SERVER in the reporting timezone (IST), so the browser's own clock/zone never decides which day is "today".
    dateRange: optional(z.enum(["today", "yesterday", "all"], { error: "dateRange must be today, yesterday or all" })),
    assignment: optional(assignmentEnum),
    managerId: optional(z.uuid()),
    salespersonId: optional(z.uuid()),
    workingStatus: optional(z.enum(LeadWorkingStatus, { error: "Invalid lead status" })),
    pending: optional(z.enum(["true"], { error: "pending must be true" })),
    bucket: optional(z.enum(["TODAY"], { error: "bucket must be TODAY" })),
    aiAgent: optional(z.enum(["ONLY", "EXCLUDE"], { error: "aiAgent must be ONLY or EXCLUDE" })),
    aiAgentIntent: optional(z.enum(["ALREADY_ORDERED", "INTERESTED"], { error: "aiAgentIntent must be ALREADY_ORDERED or INTERESTED" })),
    lead: optional(z.string().trim().max(100, "lead filter must be 100 characters or fewer")),
    contact: optional(z.string().trim().max(100, "contact filter must be 100 characters or fewer")),
    assignee: optional(z.string().trim().max(100, "assignee filter must be 100 characters or fewer")),
    lastAction: optional(z.enum(["CALL", "CALLBACK", "CONTINUE_ORDER", "NONE"], { error: "Invalid last action" })),
    valueMin: optional(z.coerce.number({ error: "valueMin must be a number" }).min(0, "valueMin must be 0 or more")),
    valueMax: optional(z.coerce.number({ error: "valueMax must be a number" }).min(0, "valueMax must be 0 or more")),
    // Comma list of URL-encoded item keys ("s:SKU1,p:123%7CName"); decoded and validated by parseItemKeys.
    items: optional(z.string().max(4000, "items filter is too long").transform((v, ctx) => {
      const keys = parseItemKeys(v);
      if (keys === null) {
        ctx.addIssue({ code: "custom", message: "Invalid items filter" });
        return z.NEVER;
      }
      return keys;
    })),
  })
  .refine((q) => !q.dateFrom || !q.dateTo || q.dateFrom <= q.dateTo, { error: "dateFrom must not be after dateTo" })
  .refine((q) => q.valueMin === undefined || q.valueMax === undefined || q.valueMin <= q.valueMax, { error: "valueMin must not be above valueMax" });

const bulkAssignManagerSchema = z
  .object({
    abandonmentIds: z.array(z.uuid()).min(1, "No abandoned leads selected"),
    method: z.enum(["MANUAL", "ROUND_ROBIN"]),
    managerId: z.uuid().optional(),
    managerIds: z.array(z.uuid()).optional(),
  })
  .refine((data) => (data.method === "MANUAL" ? Boolean(data.managerId) : Boolean(data.managerIds?.length)), {
    message: "managerId is required for manual assignment, managerIds is required for round robin",
  });

// One request never carries more than this many leads (a request body stays small and one transaction stays short).
const MAX_BULK_ASSIGN = 5000;
const bulkAssignSalespersonSchema = z
  .object({
    abandonmentIds: z.array(z.uuid()).min(1, "No abandoned leads selected").max(MAX_BULK_ASSIGN, `Select at most ${MAX_BULK_ASSIGN} leads at a time`),
    method: z.enum(["MANUAL", "ROUND_ROBIN"]),
    salespersonId: z.uuid().optional(),
    salespersonIds: z.array(z.uuid()).max(100).optional(),
    assignments: z.array(z.object({ abandonmentId: z.uuid(), salespersonId: z.uuid() })).max(MAX_BULK_ASSIGN).optional(),
  })
  .refine((data) => (data.method === "MANUAL" ? Boolean(data.salespersonId) || Boolean(data.assignments?.length) : Boolean(data.salespersonIds?.length)), {
    message: "Choose at least one salesperson: a salesperson for the leads (manual) or the salespeople to share them between (round robin)",
  });

const assignPlanSchema = z
  .object({
    abandonmentIds: z.array(z.uuid()).min(1).max(50_000).optional(),
    filters: listQuerySchema.optional(),
    excludeIds: z.array(z.uuid()).max(5000).optional(),
    mode: z.enum(["ROUND_ROBIN", "EQUAL", "MANUAL"]),
    salespersonIds: z.array(z.uuid()).min(1, "Choose at least one telecaller").max(100),
    counts: z.array(z.object({ salespersonId: z.uuid(), count: z.number().int().min(0) })).max(100).optional(),
    expectedTotal: z.number().int().min(0).optional(),
    apply: z.boolean().default(false),
  })
  .refine((d) => Boolean(d.abandonmentIds?.length) !== Boolean(d.filters), { message: "Send either the selected leads or the filters, not both" });

const bulkUpdateLeadStatusSchema = z.object({
  abandonmentIds: z.array(z.uuid()).min(1, "No abandoned leads selected"),
  workingStatus: leadWorkingStatusEnum,
  followUpAt: z.iso.datetime({ offset: true, error: "followUpAt must be an ISO date-time" }).optional(),
});

const createRecoveryActionSchema = z.object({
  type: z.enum(RecoveryActionType, { error: "Invalid recovery action type" }),
  status: optional(z.enum(RecoveryActionStatus, { error: "Invalid recovery action status" })),
  notes: optional(z.string().trim().max(2000, "notes must be 2000 characters or fewer")),
});

const updateStatusSchema = z.object({
  status: z.enum(AbandonmentStatus, { error: "Invalid abandonment status" }),
});

export const validateIdParams = (params: unknown) => validateSchema<{ id: string }>(idParams, params);
export const validateLeadIdParams = (params: unknown) => validateSchema<{ leadId: string }>(leadIdParams, params);
export const validateListAbandonmentsQuery = (query: unknown) => validateSchema<ListAbandonmentsQuery>(listQuerySchema, query);
export const validateCreateRecoveryAction = (body: unknown) => validateSchema<CreateRecoveryActionBody>(createRecoveryActionSchema, body);
export const validateUpdateStatus = (body: unknown) => validateSchema<UpdateAbandonmentStatusBody>(updateStatusSchema, body);
export const validateBulkAssignManager = (body: unknown) => validateSchema<BulkAssignManagerBody>(bulkAssignManagerSchema, body);
export const validateBulkAssignSalesperson = (body: unknown) => validateSchema<BulkAssignSalespersonBody>(bulkAssignSalespersonSchema, body);
export const validateBulkUpdateLeadStatus = (body: unknown) => validateSchema<BulkUpdateLeadStatusBody>(bulkUpdateLeadStatusSchema, body);
export const validateAssignPlan = (body: unknown) => validateSchema<AbandonmentAssignPlanBody>(assignPlanSchema, body);
