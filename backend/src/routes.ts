import { Router } from "express";
import { moduleAccessGuard } from "@/lib/userModuleAccess.js";
import { workspaceAccessGuard } from "@modules/workspace/workspace.access.js";
import authRoutes from "@modules/auth/auth.routes.js";
import dashboardRoutes from "@modules/dashboard/dashboard.routes.js";
import adminRoutes from "@modules/admin/admin.routes.js";
import managerRoutes from "@modules/manager/manager.routes.js";
import ordersRoutes from "@modules/orders/orders.routes.js";
import ordersDashboardRoutes from "@modules/orders/orders.dashboard.routes.js";
import productsRoutes from "@modules/products/products.routes.js";
import customersRoutes from "@modules/customers/customers.routes.js";
import auditRoutes from "@modules/audit/audit.routes.js";
import whatsappRoutes from "@modules/whatsapp/whatsapp.routes.js";
import leadRoutes from "./modules/lead/lead.routes.js";
import segmentRoutes from "./modules/segments/segments.routes.js";
import paymentsRoutes from "@modules/cashfree/cashfree.routes.js";
import shipmentsRoutes from "@modules/shiprocket/shiprocket.routes.js";
import integrationsRoutes from "@modules/integrations/integrations.routes.js";
import callingRoutes from "@modules/calling/calling.routes.js";
import tasksRoutes from "@modules/tasks/tasks.routes.js";
import deliveryRoutes from "@modules/delivery/delivery.routes.js";
import offersRoutes from "@modules/offers/offers.routes.js";
import discountRoutes from "@modules/discounts/discounts.routes.js";
import couponRoutes from "@modules/coupons/coupons.routes.js";
import abandonmentRoutes from "@modules/abandonment/abandonment.routes.js";
import fastrrRecoveryRoutes from "@modules/fastrr-recovery/fastrr-recovery.routes.js";
import recruitmentRoutes from "@modules/recruitment/recruitment.routes.js";
import refundRoutes from "@modules/refunds/refunds.routes.js";
import attendanceRoutes from "@modules/attendance/attendance.routes.js";
import reportAutomationRoutes, { cronRouter as reportAutomationCronRouter } from "@modules/report-automation/report-automation.routes.js";
import ticketsRoutes from "@modules/tickets/tickets.routes.js";
import performanceMatrixRoutes from "@modules/performance-matrix/matrix.routes.js";
import incentivesRoutes from "@modules/incentives/incentives.routes.js";
import { prisma } from "@/lib/prisma.js";
import { buildInfo } from "@/lib/buildInfo.js";
import { createCachedDatabaseCheck } from "@/lib/dbHealth.js";
import { requireAuth, requireRole } from "@/middlewares/auth.js";
import { publicQrRoutes } from "@modules/whatsapp/whatsapp.payment-qr.routes.js";
import { Role } from "../generated/prisma/enums.js";
import demoRoutes from "@modules/demo/demo.routes.js";

const router = Router();

// Liveness (no login, no database): the original { success, message } plus which commit is running and the environment, so a deploy can be verified without access to the host.
router.get("/health", (_req, res) => {
  res.status(200).json({ success: true, message: "ok", ...buildInfo() });
});

// Readiness: actually reaches the database (this wakes a suspended Neon compute), so it is admin-only and cached for 30 s - an open endpoint would let anyone keep the database awake
// and burn the compute quota. Deliberately separate from /health so uptime monitors never touch the database. Do NOT point a monitor at this route.
const checkDb = createCachedDatabaseCheck(prisma);
router.get("/health/db", requireAuth, requireRole(Role.ADMIN), async (_req, res) => {
  const health = await checkDb();
  res.setHeader("Cache-Control", "no-store");
  res.status(health.ok ? 200 : 503).json({ success: health.ok, message: health.ok ? "database reachable" : "database unavailable", data: health });
});

// Public (no login): the signed QR image of an open payment link, fetched by WhatsApp's servers. See whatsapp.payment-qr.ts.
router.use("/public/payment-qr", publicQrRoutes);
// The isolated DEMO API (404 unless DEMO_MODE_ENABLED=true). Self-contained: it never touches the database or an integration - see modules/demo.
router.use("/demo", demoRoutes);
router.use("/auth", authRoutes);
// Per-user module restrictions (see userModuleAccess.ts): refuses a restricted user's calls to the modules they may not use. Runs before every module router below.
router.use(moduleAccessGuard);
// An AI Adoption login may use only the modules on its allow-list (see workspace.access.ts). Main CRM requests pass straight through.
router.use(workspaceAccessGuard);
router.use("/dashboard", dashboardRoutes);
router.use("/admin", adminRoutes);
router.use("/manager", managerRoutes);
router.use("/orders-dashboard", ordersDashboardRoutes); // Admin / Manager only (website vs telecaller orders)
router.use("/orders", ordersRoutes);
router.use("/discounts", discountRoutes);
router.use("/coupons", couponRoutes);
router.use("/offers", offersRoutes);
router.use("/products", productsRoutes);
router.use("/customers", customersRoutes);
router.use("/audit", auditRoutes);
router.use("/whatsapp", whatsappRoutes);
router.use("/payments", paymentsRoutes);
router.use("/shipments", shipmentsRoutes);
router.use("/integrations", integrationsRoutes);
router.use("/lead", leadRoutes);
router.use("/segments", segmentRoutes);
router.use("/calling", callingRoutes);
router.use("/tasks", tasksRoutes);
router.use("/delivery", deliveryRoutes);
router.use("/abandonments", abandonmentRoutes);
router.use("/fastrr-recovery", fastrrRecoveryRoutes);
router.use("/recruitment", recruitmentRoutes);
router.use("/refund-requests", refundRoutes);
router.use("/attendance", attendanceRoutes);
router.use("/report-automation/cron", reportAutomationCronRouter);
router.use("/report-automation", reportAutomationRoutes);
router.use("/tickets", ticketsRoutes);
router.use("/performance-matrix", performanceMatrixRoutes);
router.use("/incentives", incentivesRoutes);

export default router;
