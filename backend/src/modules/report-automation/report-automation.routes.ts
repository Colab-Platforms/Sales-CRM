import { Router } from "express";
import { requireAuth, requireRole } from "@/middlewares/auth.js";
import { Role } from "../../../generated/prisma/enums.js";
import { addSavedContact, listPreviousContacts, removePrivateContact, listSavedContacts, removeSavedContact, saveExistingContact, cancelCustomerMessage, createCustomerMessage, getCustomerMessage, listCustomerMessages, listCustomerTemplates, previewCustomerMessage, searchCustomerContacts } from "./report-automation.customer-message.controller.js";
import { cancelScheduled, deleteDelivery, setAutomationEnabled, cronTick, getConfig, getScheduled, getStatus, getTracking, listDeliveries, listSnapshots, previewReport, addApprovedTemplate, listApprovedTemplates, retryDelivery, sendTestReport, updateConfig } from "./report-automation.controller.js";

// WhatsApp Report Automation: Admin and Manager only, on every route (the UI hides the page for other roles, but this is the enforcement). Nothing here is public.
// The secret-protected external trigger is mounted BEFORE the user routes (it has no user): see cronTick.
export const cronRouter = Router();
cronRouter.post("/tick", cronTick);

const router = Router();
router.use(requireAuth, requireRole(Role.ADMIN, Role.MANAGER));

router.get("/config", getConfig);
router.put("/config", updateConfig);
router.get("/preview", previewReport);
router.post("/test-send", sendTestReport);
router.get("/deliveries", listDeliveries);
router.get("/status", getStatus);
router.get("/tracking", getTracking);
router.get("/snapshots", listSnapshots);
router.get("/scheduled", getScheduled);
router.post("/scheduled/cancel", requireRole(Role.ADMIN), cancelScheduled); // Admin only (also enforced in the service)
router.put("/enabled", setAutomationEnabled);
router.delete("/deliveries/:id", requireRole(Role.ADMIN), deleteDelivery);
router.post("/deliveries/:id/retry", retryDelivery);
router.get("/templates/approved", requireRole(Role.ADMIN), listApprovedTemplates); // Admin only: Meta's live APPROVED list (read-only)
router.post("/templates/add", requireRole(Role.ADMIN), addApprovedTemplate);

// Customer Message: a manual template message to selected CRM contacts (same Admin / Manager gate as every route above).
router.get("/customer-messages/templates", listCustomerTemplates);
router.get("/customer-messages/contacts", searchCustomerContacts);
router.post("/customer-messages/preview", previewCustomerMessage);
// Saved contacts (must stay ahead of "/customer-messages/:id"). Reading, adding and saving follow the lead scope (Admin and Manager); removing from the list is Admin only.
router.get("/customer-messages/saved-contacts", listSavedContacts);
router.get("/customer-messages/previous-contacts", listPreviousContacts);
router.post("/customer-messages/saved-contacts", addSavedContact);
router.post("/customer-messages/saved-contacts/existing", saveExistingContact);
router.delete("/customer-messages/saved-contacts/private/:id", removePrivateContact);
router.delete("/customer-messages/saved-contacts/:leadId", requireRole(Role.ADMIN), removeSavedContact);
router.get("/customer-messages", listCustomerMessages);
router.post("/customer-messages", createCustomerMessage);
router.get("/customer-messages/:id", getCustomerMessage);
router.post("/customer-messages/:id/cancel", cancelCustomerMessage);

export default router;
