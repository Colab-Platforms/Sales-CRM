import { Router } from "express";
import {
  listLeads,
  exportLeads,
  exportSelectedLeads,
  getLead,
  getBucketSummary,
  createLead,
  updateLead,
  deleteLead,
  getAssignmentHistory,
  bulkAssignManager,
  bulkAssignSalesperson,
  assignTelecallers,
  getAssignTelecallersJob,
  bulkUpdateStatus,
  previewBulkDelete,
  bulkDeleteLeads,
  previewImport,
  confirmImport,
  getImportBatch,
} from "./lead.controller.js";
import { requireAuth, requireRole } from "@/middlewares/auth.js";
import { lplAdmin } from "./lpl/lpl.routes.js";
import { csvUpload, leadImportUpload } from "@/middlewares/upload.js";
import { analyzeImportFile, getImportProgress, getImportReport, startImportFile, updateImportMapping } from "./import/import.controller.js";
import { Role } from "../../../generated/prisma/enums.js";

const router = Router();

router.use(requireAuth);
router.use("/lpl", requireRole(Role.ADMIN), lplAdmin);

router.get("/leads", requireRole(Role.ADMIN, Role.MANAGER, Role.SALESPERSON), listLeads);
// Excel / CSV download of what the list shows for the same filters. Before /leads/:id, which would take "export" for an id.
router.get("/leads/export", requireRole(Role.ADMIN, Role.MANAGER, Role.SALESPERSON), exportLeads);
// The same file for only the ticked leads (a POST because the ids do not fit in an address).
router.post("/leads/export", requireRole(Role.ADMIN, Role.MANAGER, Role.SALESPERSON), exportSelectedLeads);
router.get("/leads/bucket/summary", requireRole(Role.MANAGER), getBucketSummary);
router.get("/leads/:id", requireRole(Role.ADMIN, Role.MANAGER, Role.SALESPERSON), getLead);
router.get("/leads/:id/assignments", requireRole(Role.ADMIN, Role.MANAGER, Role.SALESPERSON), getAssignmentHistory);
router.post("/leads", requireRole(Role.ADMIN, Role.MANAGER, Role.SALESPERSON), createLead);
router.patch("/leads/:id", requireRole(Role.ADMIN, Role.MANAGER, Role.SALESPERSON), updateLead);
// Deletion is destructive and irreversible, so - unlike edit - it is restricted to ADMIN only,
// on top of the same RBAC/lead-scope check every other single-lead route already applies.
router.delete("/leads/:id", requireRole(Role.ADMIN), deleteLead);

router.post("/leads/bulk/assign-manager", requireRole(Role.ADMIN), bulkAssignManager);
router.post("/leads/bulk/assign-salesperson", requireRole(Role.ADMIN, Role.MANAGER), bulkAssignSalesperson);
// Assign telecallers by status category or ticked leads, round robin or manual counts (preview, then confirm). Admin: any lead; Manager: only their own leads and team.
router.post("/leads/bulk/assign-plan", requireRole(Role.ADMIN, Role.MANAGER), assignTelecallers);
router.get("/leads/bulk/assign-plan/:jobId", requireRole(Role.ADMIN, Role.MANAGER), getAssignTelecallersJob);
router.post("/leads/bulk/update-status", requireRole(Role.ADMIN), bulkUpdateStatus);
// Bulk deletion: ADMIN only, like deleting one lead. Leads that have orders are never deleted (see LeadService.bulkDeleteLeads).
router.post("/leads/bulk/delete/preview", requireRole(Role.ADMIN), previewBulkDelete);
router.post("/leads/bulk/delete", requireRole(Role.ADMIN), bulkDeleteLeads);

router.post(
  "/leads/import/preview",
  requireRole(Role.ADMIN, Role.MANAGER),
  csvUpload.single("file"),
  previewImport,
);
router.post("/leads/import/:batchId/confirm", requireRole(Role.ADMIN, Role.MANAGER), confirmImport);
router.get("/leads/import/:batchId", requireRole(Role.ADMIN, Role.MANAGER), getImportBatch);

// File import v2 (Excel / CSV, automatic column detection, campaign segment, background processing with progress). The routes above stay for the old CSV flow.
router.post("/leads/import/file", requireRole(Role.ADMIN, Role.MANAGER), leadImportUpload.single("file"), analyzeImportFile);
router.patch("/leads/import/:batchId/mapping", requireRole(Role.ADMIN, Role.MANAGER), updateImportMapping);
router.post("/leads/import/:batchId/start", requireRole(Role.ADMIN, Role.MANAGER), startImportFile);
router.get("/leads/import/:batchId/progress", requireRole(Role.ADMIN, Role.MANAGER), getImportProgress);
router.get("/leads/import/:batchId/report", requireRole(Role.ADMIN, Role.MANAGER), getImportReport);

export default router;
