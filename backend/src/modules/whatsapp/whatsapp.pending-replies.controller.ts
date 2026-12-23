import { Response } from "express";
import { sendResponse } from "@/utils/responseUtils.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import type { AuthRequest } from "@/middlewares/auth.js";
import WhatsAppPendingReplyService from "./whatsapp.pending-replies.js";

const service = new WhatsAppPendingReplyService();

/** GET /whatsapp/conversations/pending-counts - the numbers beside the Inbox and Lead Distributors tabs (conversations waiting for a staff reply). */
export const getPendingReplyCounts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    sendResponse(res, true, await service.counts(req.user!), "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};
