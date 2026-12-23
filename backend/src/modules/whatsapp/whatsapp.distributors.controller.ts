import { Response } from "express";
import { z } from "zod";
import { sendResponse } from "@/utils/responseUtils.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import type { AuthRequest } from "@/middlewares/auth.js";
import { validateSchema } from "@/utils/validate.js";
import WhatsAppDistributorService from "./whatsapp.distributors.service.js";

const service = new WhatsAppDistributorService();
const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).optional(),
});

/** GET /whatsapp/distributors/conversations - the Lead Distributors tab. Admin, Manager and Telecaller (the roles that already read the company-wide Inbox). */
export const listDistributorConversations = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(querySchema, req.query);
    if (error) {
      sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
      return;
    }
    sendResponse(res, true, await service.listConversations(req.user!, value), "OK", STATUS_CODES.OK);
  } catch (error: any) {
    sendResponse(res, false, null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);
  }
};
