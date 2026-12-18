import type { Response } from "express";
import { z } from "zod";
import type { AuthRequest } from "@/middlewares/auth.js";
import { sendResponse } from "@/utils/responseUtils.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { validateSchema } from "@/utils/validate.js";
import { CustomerMessageService } from "./report-automation.customer-message.service.js";
import { CustomerContactService } from "./report-automation.customer-contacts.service.js";

// Customer Message routes (mounted under /report-automation/customer-messages, Admin and Manager only - the router-level gate in report-automation.routes.ts).
const service = new CustomerMessageService();
const contacts = new CustomerContactService();
// `data` carries the application's own machine-readable reason (TEMPLATE_CHANGED, REQUEST_CHANGED) so the page can react to it.
const fail = (res: Response, error: { message: string; statusCode?: number; data?: unknown }) => sendResponse(res, false, error.statusCode && error.statusCode < 500 ? (error.data ?? null) : null, error.message, error.statusCode ?? STATUS_CODES.SERVER_ERROR);

const uuid = z.uuid({ error: "Invalid id" });
const values = z.record(z.string().max(100), z.union([z.string().max(2000), z.number()]), { error: "Enter a value for every field" });
const previewSchema = z.object({ templateId: uuid, values });
const createSchema = z.object({
  templateId: uuid,
  values,
  leadIds: z.array(uuid, { error: "Select at least one recipient" }).max(100, { error: "At most 100 recipients per message" }),
  reportRecipientIds: z.array(uuid).max(100, { error: "At most 100 recipients per message" }).optional(),
  contactIds: z.array(uuid).max(100, { error: "At most 100 recipients per message" }).optional(),
  sendAt: z.string().max(40).nullable().optional(),
  idempotencyKey: z.string().min(8, { error: "A request key is required" }).max(80),
  reviewToken: z.string({ error: "Preview the message before sending it" }).regex(/^[a-f0-9]{64}$/, { error: "Preview the message before sending it" }),
}).refine((v) => v.leadIds.length + (v.reportRecipientIds?.length ?? 0) + (v.contactIds?.length ?? 0) > 0, { error: "Select at least one recipient" });
const savedListSchema = z.object({ search: z.string().trim().max(100).default("") });
const addContactSchema = z.object({ name: z.string({ error: "Enter the contact's name." }).max(200), phone: z.string({ error: "Enter a WhatsApp number." }).max(40) });
const saveExistingSchema = z.object({ leadId: uuid });
const leadIdSchema = z.object({ leadId: uuid });
const searchSchema = z.object({ search: z.string().trim().max(100).default(""), limit: z.coerce.number().int().min(1).max(50).default(25) });
const idSchema = z.object({ id: uuid });

export const listCustomerTemplates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    sendResponse(res, true, await service.approvedTemplates(req.user!), "OK", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const searchCustomerContacts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(searchSchema, req.query);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    sendResponse(res, true, await service.searchContacts(req.user!, value.search, value.limit), "OK", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const previewCustomerMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(previewSchema, req.body);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    sendResponse(res, true, await service.preview(value.templateId, value.values, req.user!), "OK", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const createCustomerMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(createSchema, req.body);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    const batch = await service.create(req.user!, value);
    sendResponse(res, true, batch, batch.status === "SCHEDULED" ? "Scheduled" : batch.reused ? "Already sent" : "Sent to WhatsApp", batch.reused ? STATUS_CODES.OK : STATUS_CODES.CREATED);
  } catch (e: any) {
    fail(res, e);
  }
};

export const listCustomerMessages = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    sendResponse(res, true, await service.list(req.user!), "OK", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const getCustomerMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(idSchema, req.params);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    sendResponse(res, true, await service.getBatch(req.user!, value.id), "OK", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const cancelCustomerMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(idSchema, req.params);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    sendResponse(res, true, await service.cancel(req.user!, value.id), "Cancelled", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const listSavedContacts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(savedListSchema, req.query);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    sendResponse(res, true, await contacts.list(req.user!, value.search), "OK", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const listPreviousContacts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(savedListSchema, req.query);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    sendResponse(res, true, await contacts.previouslyMessaged(req.user!, value.search), "OK", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const addSavedContact = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(addContactSchema, req.body);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    const result = await contacts.add(req.user!, value);
    const message = result.outcome === "CREATED" ? "Contact added" : result.outcome === "SAVED_PRIVATE" ? "Saved to your contacts. It is available only to you; no CRM record was created or changed." : `This number was already in the CRM as ${result.contact.name}. It is now a saved contact; no second record was created.`;
    sendResponse(res, true, result, message, result.outcome === "SAVED_EXISTING" ? STATUS_CODES.OK : STATUS_CODES.CREATED);
  } catch (e: any) {
    fail(res, e);
  }
};

export const saveExistingContact = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(saveExistingSchema, req.body);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    sendResponse(res, true, await contacts.saveExisting(req.user!, value.leadId), "Saved", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const removePrivateContact = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(idSchema, req.params);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    sendResponse(res, true, await contacts.removePrivate(req.user!, value.id), "Removed from your saved contacts", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

export const removeSavedContact = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { error, value } = validateSchema(leadIdSchema, req.params);
    if (error) return void sendResponse(res, false, null, error.message, STATUS_CODES.BAD_REQUEST);
    sendResponse(res, true, await contacts.remove(req.user!, value.leadId), "Removed from saved contacts", STATUS_CODES.OK);
  } catch (e: any) {
    fail(res, e);
  }
};

/** One scheduler tick for scheduled Customer Messages (called from the existing report scheduler tick and the cron trigger). */
export const runCustomerMessagesDue = (): Promise<{ started: number }> => service.runDue();
