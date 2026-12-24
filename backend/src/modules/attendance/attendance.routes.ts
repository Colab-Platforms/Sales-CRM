import { Router } from "express";
import { requireAuth, requireRole } from "@/middlewares/auth.js";
import { Role } from "../../../generated/prisma/enums.js";
import { SHIFT_ROLES } from "./attendance.constants.js";
import {
  endShift,
  getBreakLimit,
  getMyShift,
  getRecords,
  getReport,
  getTeam,
  heartbeat,
  setBreakLimit,
  setStatus,
  startShift,
  streamMyPresence,
  streamTeam,
} from "./attendance.controller.js";

const router = Router();

router.use(requireAuth);

// Salesperson, manager, admin: their own shift (every handler acts on the signed-in user only).
router.post("/start", requireRole(...SHIFT_ROLES), startShift);
router.post("/status", requireRole(...SHIFT_ROLES), setStatus);
router.post("/heartbeat", requireRole(...SHIFT_ROLES), heartbeat);
router.post("/end", requireRole(...SHIFT_ROLES), endShift);
router.get("/me", requireRole(...SHIFT_ROLES), getMyShift);
router.get("/stream", requireRole(...SHIFT_ROLES), streamMyPresence);

// Manager (direct reports) / admin (every salesperson): live board.
router.get("/team", requireRole(Role.ADMIN, Role.MANAGER), getTeam);
router.get("/team/stream", requireRole(Role.ADMIN, Role.MANAGER), streamTeam);

// Max teammates allowed on a break at once (per manager).
router.get("/break-limit", requireRole(Role.ADMIN, Role.MANAGER), getBreakLimit);
router.put("/break-limit", requireRole(Role.ADMIN, Role.MANAGER), setBreakLimit);

// Attendance records over a date range (Present / Absent per employee per day), for filters, reports and
// the calendars. A salesperson is limited to their own records by the service.
router.get("/records", requireRole(Role.ADMIN, Role.MANAGER, Role.SALESPERSON), getRecords);

// Daily report; a salesperson is limited to their own row by the service.
router.get("/report", requireRole(Role.ADMIN, Role.MANAGER, Role.SALESPERSON), getReport);

export default router;
