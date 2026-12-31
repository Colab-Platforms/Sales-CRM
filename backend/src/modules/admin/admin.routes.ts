import { Router } from "express";
import {
  createManager,
  listManagers,
  getManager,
  updateManager,
  deactivateManager,
  resetManagerPassword,
  createSalesperson,
  listSalespersons,
  updateSalesperson,
  resetSalespersonPassword,
  listAccessSections,
  getSalespersonAccess,
  updateSalespersonAccess,
  createHr,
  listHr,
  createAdmin,
  listAdmins,
  updateAdmin,
  createRecruiter,
  listRecruiters,
  updateRecruiter,
  resetRecruiterPassword,
  resetHrPassword,
  resetAdminPassword,
  createGroup,
  listGroups,
  getGroup,
  updateGroup,
  deleteGroup,
  addNewSalespersonToGroup,
  addExistingSalespersonToGroup,
  removeSalespersonFromGroup,
  deleteUsers,
  deleteUser,
} from "./admin.controller.js";
import { requireAuth, requireRole } from "@/middlewares/auth.js";
import { Role } from "../../../generated/prisma/enums.js";

const router = Router();

router.use(requireAuth);

const adminOnly = requireRole(Role.ADMIN);
const adminOrHr = requireRole(Role.ADMIN, Role.HR);

// Manager accounts: ADMIN + HR can add managers; edit/deactivate/password
// reset stay ADMIN-only.
router.post("/managers", adminOrHr, createManager);
router.get("/managers", adminOrHr, listManagers);
router.get("/managers/:id", adminOrHr, getManager);
router.patch("/managers/:id", adminOnly, updateManager);
router.delete("/managers/:id", adminOnly, deactivateManager);
router.patch("/managers/:id/password", adminOnly, resetManagerPassword);

// Soft delete of any user account(s): ADMIN only. The bulk route must stay before /users/:id.
router.post("/users/bulk-delete", adminOnly, deleteUsers);
router.delete("/users/:id", adminOnly, deleteUser);

// HR accounts: ADMIN only.
router.post("/hr", adminOnly, createHr);
router.get("/hr", adminOnly, listHr);
router.patch("/hr/:id/password", adminOnly, resetHrPassword);

// Admin accounts: ADMIN only (HR and everyone else get 403). ADMIN is the top role; there is no SUPERADMIN.
router.post("/admins", adminOnly, createAdmin);
router.get("/admins", adminOnly, listAdmins);
router.patch("/admins/:id", adminOnly, updateAdmin);
router.patch("/admins/:id/password", adminOnly, resetAdminPassword);

// Recruiters (they call job applicants): ADMIN + HR.
router.post("/recruiters", adminOrHr, createRecruiter);
router.get("/recruiters", adminOrHr, listRecruiters);
router.patch("/recruiters/:id", adminOrHr, updateRecruiter);
router.patch("/recruiters/:id/password", adminOrHr, resetRecruiterPassword);

// Salespersons: ADMIN + HR.
router.post("/salespersons", adminOrHr, createSalesperson);
router.get("/salespersons", adminOrHr, listSalespersons);
router.patch("/salespersons/:id", adminOrHr, updateSalesperson);
router.patch("/salespersons/:id/password", adminOrHr, resetSalespersonPassword);
// Team Lead access: extra Admin Panel sections for one telecaller. ADMIN only (HR manages accounts but does not hand out access).
router.get("/access/sections", adminOnly, listAccessSections);
router.get("/salespersons/:id/access", adminOnly, getSalespersonAccess);
router.put("/salespersons/:id/access", adminOnly, updateSalespersonAccess);

// Groups (teams): ADMIN + HR, org-wide.
router.post("/groups", adminOrHr, createGroup);
router.get("/groups", adminOrHr, listGroups);
router.get("/groups/:groupId", adminOrHr, getGroup);
router.patch("/groups/:groupId", adminOrHr, updateGroup);
router.delete("/groups/:groupId", adminOrHr, deleteGroup);
router.post("/groups/:groupId/members", adminOrHr, addNewSalespersonToGroup);
router.post("/groups/:groupId/members/existing", adminOrHr, addExistingSalespersonToGroup);
router.delete("/groups/:groupId/members/:userId", adminOrHr, removeSalespersonFromGroup);

export default router;
