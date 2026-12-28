import { Response } from "express";
import { sendResponse } from "@/utils/responseUtils.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { logger } from "@/utils/logger.js";
import LeadService from "./lead.service.js";
import { sendLeadExport, type ExportFormat } from "./lead.export.js";
import type { AuthRequest } from "@/middlewares/auth.js";
import {
  validateCreateLeadSchema,
  validateUpdateLeadSchema,
  validateListLeadsQuerySchema,
  validateExportLeadsQuerySchema,
  validateExportSelectedLeadsSchema,
  validateBulkAssignManagerSchema,
  validateBulkAssignSalespersonSchema,
  validateAssignPlanSchema,
  validateBulkUpdateStatusSchema,
  validateImportPreviewSchema,
  validateBulkDeleteSchema,
  validateBulkDeletePreviewSchema,
} from "./lead.validators.js";
import { publicMessage } from "../../utils/publicErrors.js";

const leadService = new LeadService();

/** Deletion errors for the user: an expected refusal (ApiError: 4xx with its own text) is shown as is; anything else (a database error) is logged in full on the server and the screen gets a plain message, never raw query text. */
function deletionFailure(res: Response, error: any, what: string): void {
  if (error?.statusCode && error.statusCode < 500) {
    sendResponse(res, false, error.data ?? null, error.message, error.statusCode);
    return;
  }
  logger.error(`${what} failed: ${error?.name ?? "Error"} ${error?.code ?? ""} ${String(error?.message ?? "").replace(/\s+/g, " ").slice(0, 600)}`);
  sendResponse(res, false, null, publicMessage(`${what} could not be completed because of an internal error. Each batch is all-or-nothing, so no lead was left half-deleted; leads already deleted in earlier batches stay deleted. You can run it again to continue.`), STATUS_CODES.SERVER_ERROR);
}

export const listLeads = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateListLeadsQuerySchema(req.query);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await leadService.listLeads(req.user!, value);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

/** Sends leads as a file. Streamed: the first leads are read before anything is sent, so a failure up to then is still a normal error answer. `what` says which leads they are, for the log. */
async function sendLeadFile(req: AuthRequest, res: Response, format: ExportFormat, selection: Parameters<LeadService["exportBatches"]>[1], what: string): Promise<void> {
  try {
    const rows = await sendLeadExport(res, format, req.user!.role, leadService.exportBatches(req.user!, selection));
    logger.info(`Lead export: user ${req.user!.id} (${req.user!.role}), ${rows} leads, ${format}, ${what}`);
  } catch (error: any) {
    if (res.headersSent) {
      // Part of the file is already out. Cutting the connection makes the browser report a failed download; ending normally would pass off a short file as complete.
      if (error?.code !== "ERR_STREAM_PREMATURE_CLOSE") logger.error(`Lead export stopped part-way: ${error?.name ?? "Error"} ${String(error?.message ?? "").replace(/\s+/g, " ").slice(0, 300)}`);
      res.destroy();
      return;
    }
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
}

/** The Leads page's list for the same filters and the same role, as a file. */
export const exportLeads = async (req: AuthRequest, res: Response): Promise<void> => {
  const { error, value } = validateExportLeadsQuerySchema(req.query);
  if (error) {
    sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    return;
  }
  const { format, ...filters } = value;
  // Filter names only: a search can hold a phone number.
  await sendLeadFile(req, res, format, filters, `filters: ${Object.keys(filters).join(", ") || "none"}`);
};

/** Only the leads ticked on the Leads page, as a file. */
export const exportSelectedLeads = async (req: AuthRequest, res: Response): Promise<void> => {
  const { error, value } = validateExportSelectedLeadsSchema(req.body);
  if (error) {
    sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    return;
  }
  await sendLeadFile(req, res, value.format, { leadIds: value.leadIds }, "ticked leads");
};

export const getBucketSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await leadService.getBucketSummary(req.user!.id, req.query.kind === "ABANDONED" ? "ABANDONED" : "LEAD");
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const getLead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await leadService.getLeadById(req.user!, req.params.id as string);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const createLead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateCreateLeadSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await leadService.createLead(req.user!, value);
    sendResponse(res, true, result, "Lead created successfully.", STATUS_CODES.CREATED);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const updateLead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateUpdateLeadSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await leadService.updateLead(req.user!, req.params.id as string, value);
    sendResponse(res, true, result, "Lead updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const deleteLead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await leadService.deleteLead(req.user!, req.params.id as string);
    sendResponse(res, true, result, "Lead deleted successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    deletionFailure(res, error, "Deleting the lead");
  }
};

export const getAssignmentHistory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await leadService.getAssignmentHistory(req.user!, req.params.id as string);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const bulkAssignManager = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateBulkAssignManagerSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const { filter, leadIds, ...rest } = value;
    const result = filter ? await leadService.bulkAssignManagersByFilter(req.user!, filter, rest) : await leadService.bulkAssignManagers(req.user!.id, { ...rest, leadIds: leadIds! });
    sendResponse(res, true, result, "Leads assigned to manager successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const bulkAssignSalesperson = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateBulkAssignSalespersonSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    if (req.user!.role === "ADMIN") {
      // an Admin assigns ONE salesperson directly (not through a manager's team, and without touching the manager)
      if (value.method !== "MANUAL" || !value.salespersonId) {
        sendResponse(res, false, null, "Choose one salesperson to assign the leads to", STATUS_CODES.BAD_REQUEST);
        return;
      }
      const result = value.filter
        ? await leadService.bulkAssignSalespersonsAsAdminByFilter(req.user!, value.filter, value.salespersonId)
        : await leadService.bulkAssignSalespersonsAsAdmin(req.user!.id, { leadIds: value.leadIds!, salespersonId: value.salespersonId });
      sendResponse(res, true, result, "Leads assigned to salesperson successfully.", STATUS_CODES.OK);
      return;
    }
    const { filter, leadIds, ...rest } = value;
    const result = filter ? await leadService.bulkAssignSalespersonsByFilter(req.user!, filter, rest) : await leadService.bulkAssignSalespersons(req.user!.id, { ...rest, leadIds: leadIds! });
    sendResponse(res, true, result, "Leads assigned to salesperson successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

/** Assign telecallers (Admin / Manager): without `confirm` it only previews the split; with `confirm: true` it saves every group in one transaction. */
export const assignTelecallers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateAssignPlanSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    const result = await leadService.planTelecallerAssignment(req.user!, value.groups, value.confirm === true);
    const started = "job" in result;
    sendResponse(res, true, result, started ? "Assignment started." : result.applied ? "Leads assigned." : "Preview ready.", started ? 202 : STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const getAssignTelecallersJob = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    sendResponse(res, true, leadService.getAssignmentJob(req.user!, String(req.params.jobId)), "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const previewBulkDelete = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateBulkDeletePreviewSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    sendResponse(res, true, await leadService.previewBulkDelete(req.user!, value), "OK", STATUS_CODES.OK);
  } catch (error: any) {
    deletionFailure(res, error, "Counting the leads");
  }
};

export const bulkDeleteLeads = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateBulkDeleteSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    const { confirm: _confirm, confirmText: _confirmText, ...rest } = value;
    sendResponse(res, true, await leadService.bulkDeleteLeads(req.user!, rest), "OK", STATUS_CODES.OK);
  } catch (error: any) {
    deletionFailure(res, error, "Deleting the leads");
  }
};

export const bulkUpdateStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateBulkUpdateStatusSchema(req.body);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await leadService.bulkUpdateStatus(req.user!, value);
    sendResponse(res, true, result, "Lead status updated successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const previewImport = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.file) {
      sendResponse(res, false, null, "CSV file is required", STATUS_CODES.BAD_REQUEST);
      return;
    }

    let columnMapping: Record<string, string>;
    try {
      columnMapping = JSON.parse(req.body.columnMapping ?? "{}");
    } catch {
      sendResponse(res, false, null, "columnMapping must be valid JSON", STATUS_CODES.BAD_REQUEST);
      return;
    }

    const { error, value } = validateImportPreviewSchema({ columnMapping });
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }

    const result = await leadService.previewImport(req.user!, req.file, value.columnMapping);
    sendResponse(res, true, result, "Import previewed successfully.", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const confirmImport = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await leadService.confirmImport(req.user!, req.params.batchId as string);
    sendResponse(res, true, result, "Leads imported successfully.", STATUS_CODES.CREATED);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

export const getImportBatch = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await leadService.getImportBatch(req.user!, req.params.batchId as string);
    sendResponse(res, true, result, "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};

