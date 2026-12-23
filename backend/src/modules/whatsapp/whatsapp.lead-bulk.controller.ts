import { Response } from "express";
import { sendResponse } from "@/utils/responseUtils.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import type { AuthRequest } from "@/middlewares/auth.js";
import WhatsAppLeadBulkService from "./whatsapp.lead-bulk.service.js";
import { kickLeadBulk } from "./whatsapp.lead-bulk.worker.js";
import { validateJobRecipientsQuery, validateLeadBulkCreate, validateLeadBulkPreview } from "./whatsapp.lead-bulk.validators.js";

const service = new WhatsAppLeadBulkService();

const fail = (res: Response, error: any) => sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
const bad = (res: Response, message: string) => sendResponse(res, false, null, message, STATUS_CODES.BAD_REQUEST);

// Admin and Manager only (the routes say so). The caller's lead scope is applied when the selection is resolved, so a Manager can only ever message leads they can see.
export const previewLeadBulk = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateLeadBulkPreview(req.body);
    if (error) return bad(res, error.message);
    sendResponse(res, true, await service.preview(req.user!, value), "OK", STATUS_CODES.OK);
  } catch (e) {
    fail(res, e);
  }
};

export const createLeadBulkJob = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateLeadBulkCreate(req.body);
    if (error) return bad(res, error.message);
    const job = await service.createJob(req.user!, value);
    kickLeadBulk();
    sendResponse(res, true, job, "Bulk send started.", 202);
  } catch (e) {
    fail(res, e);
  }
};

export const listLeadBulkJobs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    sendResponse(res, true, await service.listJobs(req.user!), "OK", STATUS_CODES.OK);
  } catch (e) {
    fail(res, e);
  }
};

export const getLeadBulkJob = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    sendResponse(res, true, await service.getProgress(req.user!, req.params.id as string), "OK", STATUS_CODES.OK);
  } catch (e) {
    fail(res, e);
  }
};

export const listLeadBulkRecipients = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateJobRecipientsQuery(req.query);
    if (error) return bad(res, error.message);
    sendResponse(res, true, await service.listRecipients(req.user!, req.params.id as string, value), "OK", STATUS_CODES.OK);
  } catch (e) {
    fail(res, e);
  }
};

export const cancelLeadBulkJob = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    sendResponse(res, true, await service.cancelJob(req.user!, req.params.id as string), "Bulk send cancelled.", STATUS_CODES.OK);
  } catch (e) {
    fail(res, e);
  }
};
