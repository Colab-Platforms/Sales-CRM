import { z } from "zod";
import { validateSchema } from "@/utils/validate.js";
import { isAiAdoption } from "../workspace/workspace.context.js";
import { MAX_JOB_RECIPIENTS, type LeadBulkCreateInput, type LeadBulkInput } from "./whatsapp.lead-bulk.types.js";

// Mirrors the All Leads list query (lead.validators.ts) so the server can resolve exactly what the page shows - including the AI Agent filters the older id-filter selection does not carry.
const priorityEnum = z.enum(["LOW", "MEDIUM", "HIGH"]);
const workingStatusEnum = z.enum(["NEW", "ASSIGNED", "RINGING", "BUSY", "CALL_BACK", "FOLLOW_UP", "SWITCHED_OFF", "DND", "NOT_REACHABLE", "INTERESTED", "NOT_INTERESTED", "CONVERTED", "CATALOG_SENT"]);
const personFilter = z.union([z.string().guid(), z.literal("NONE")]);
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Dates must look like 2026-11-24");

const filterSchema = z
  .object({
    sourceId: z.string().guid().optional(),
    segmentId: z.string().guid().optional(),
    customerClass: z.enum(["REPEAT", "LOYAL", "VIP"]).optional(),
    workingStatus: workingStatusEnum.optional(),
    lifecycleStage: z.enum(["LEAD", "CUSTOMER"]).optional(),
    assignment: z.enum(["UNASSIGNED", "ASSIGNED_TO_MANAGER", "ASSIGNED_TO_SALESPERSON"]).optional(),
    managerId: personFilter.optional(),
    salespersonId: personFilter.optional(),
    bucket: z.enum(["TODAY"]).optional(),
    search: z.string().max(255).optional(),
    aiAgent: z.enum(["ONLY", "EXCLUDE"]).optional(),
    aiAgentIntent: z.enum(["ALREADY_ORDERED", "INTERESTED"]).optional(),
    name: z.string().trim().max(100).optional(),
    contact: z.string().trim().max(100).optional(),
    priority: priorityEnum.optional(),
    createdFrom: isoDay.optional(),
    createdTo: isoDay.optional(),
  })
  .strict();

const values = z.record(z.string().max(100), z.string().max(1000)).optional();

const baseObject = z.object({
  leadIds: z.array(z.string().guid()).min(1, "Select at least one lead").max(MAX_JOB_RECIPIENTS, `Select ${MAX_JOB_RECIPIENTS.toLocaleString("en-IN")} leads or fewer, or use a filter`).optional(),
  filter: filterSchema.optional(),
  expectedTotal: z.number().int().min(0).optional(),
  templateId: z.string().guid("Invalid template id"),
  manualValues: values,
  fallbackValues: values,
});

const oneSelection = (v: { leadIds?: unknown; filter?: Record<string, unknown> }) => (v.leadIds ? 1 : 0) + (v.filter ? 1 : 0) === 1;
const selectionMessage = { message: "Send either leadIds or a filter, not both or neither" };
// In the main CRM, messaging the whole unfiltered list at once is never allowed (same rule as the filter-wide delete). AI Adoption may: its list exists to be messaged.
const filterNotEmpty = (v: { filter?: Record<string, unknown> }) => !v.filter || Object.keys(v.filter).length > 0 || isAiAdoption();
const filterNotEmptyMessage = { message: "Apply at least one filter or search first: messaging every lead at once is not allowed" };

const previewSchema = baseObject.refine(oneSelection, selectionMessage).refine(filterNotEmpty, filterNotEmptyMessage);
const createSchema = baseObject
  .extend({ idempotencyKey: z.string().min(8, "Missing idempotency key").max(80) })
  .refine(oneSelection, selectionMessage)
  .refine(filterNotEmpty, filterNotEmptyMessage);

export const validateLeadBulkPreview = (body: unknown) => validateSchema<LeadBulkInput>(previewSchema, body);
export const validateLeadBulkCreate = (body: unknown) => validateSchema<LeadBulkCreateInput>(createSchema, body);

export const jobRecipientsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  status: z.enum(["PENDING", "SUBMITTED", "DELIVERED", "READ", "FAILED", "SKIPPED"]).optional(),
});
export const validateJobRecipientsQuery = (q: unknown) => validateSchema<z.infer<typeof jobRecipientsQuery>>(jobRecipientsQuery, q);
