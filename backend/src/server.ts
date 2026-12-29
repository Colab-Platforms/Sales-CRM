import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import routes from "./routes.js";
import { createCorsOptions } from "./lib/cors.js";
import { errorHandler } from "./middlewares/errorHandler.js";
import { requestId } from "./middlewares/requestId.js";
import { createRequestLog } from "./middlewares/requestLog.js";
import { configureServerTimeouts } from "./lib/httpServer.js";
import { startProcessDiagnostics } from "./lib/processDiagnostics.js";
import { notFoundHandler } from "./middlewares/notFoundHandler.js";
import { trackErrorOrigin } from "./utils/errorOrigin.js";
import sanitizeMiddleware from "./middlewares/sanitize.js";
import shopifyWebhookRoutes, { startShopifyCancelSync, startShopifyCatchUp, startShopifyWebhookWorker } from "./modules/shopify/shopify.webhook.routes.js";
import whatsappWebhookRoutes, { startWhatsAppWebhookWorker } from "./modules/whatsapp/whatsapp.webhook.routes.js";
import cashfreeWebhookRoutes, { startCashfreeReconciler, startCashfreeWebhookWorker } from "./modules/cashfree/cashfree.webhook.routes.js";
import shiprocketWebhookRoutes, { startShiprocketWebhookWorker } from "./modules/shiprocket/shiprocket.webhook.routes.js";
import shiprocketAbandonmentWebhookRoutes, { startAbandonmentReconcileJob, startAbandonmentWebhookWorker } from "./modules/shiprocket/shiprocket.abandonment.webhook.routes.js";
import aisensyProjectWebhookRoutes, { startAiSensyProjectWebhookWorker } from "./modules/whatsapp/whatsapp.aisensy.webhook.routes.js";
import whatsappMetaWebhookRoutes, { startMetaWebhookWorker } from "./modules/whatsapp/whatsapp.meta.webhook.routes.js";
import { startOmsForwardWorker } from "./modules/whatsapp/whatsapp.oms-forward.js";
import legalRoutes from "./modules/legal/legal.routes.js";
import { agencyJsonErrorHandler, createAgencyRoutes } from "./modules/agency/agency.routes.js";
import { createHrmsRouter } from "./modules/hrms/hrms.routes.js";
import { resumeImportsOfThisSide, resumeInterruptedImports } from "./modules/lead/import/import.runner.js";
import { webhookPath } from "./modules/lead/lpl/lpl.google.js";
import { googleLplWebhook } from "./modules/lead/lpl/lpl.routes.js";
import { startLplSync } from "./modules/lead/lpl/lpl.sync.js";
import { startLifecycleAutomationScheduler } from "./modules/whatsapp/whatsapp.automation.scheduler.js";
import { startCampaignScheduler } from "./modules/whatsapp/whatsapp.campaign.scheduler.js";
import { startLeadBulkScheduler, type LeadBulkSchedulerHandle } from "./modules/whatsapp/whatsapp.lead-bulk.worker.js";
import { startFollowupSweeper } from "./modules/whatsapp/whatsapp.followup.service.js";
import { startReportAutomationScheduler } from "./modules/report-automation/report-automation.scheduler.js";
import { startAbandonedPoolSweep } from "./modules/abandonment/abandonment.pool.scheduler.js";
import { startIdempotencyPruneJob } from "./modules/orders/orders.idempotency.prune.js";
import { startCallTranscriptionWorker } from "./modules/calling/calling.transcription.js";
import { releaseRunningExports, startRecordingExportMaintenance, startRecordingExportWorker } from "./modules/abandonment/recording-export.service.js";
import { attendanceService } from "./modules/attendance/attendance.service.js";
import { assertSandboxProcess } from "./modules/cashfree/cashfree.sandbox-guard.js";
import { installGracefulShutdown } from "./lib/gracefulShutdown.js";
import { drainWhatsAppBackgroundWork } from "./modules/whatsapp/whatsapp.service.js";
import { startAiAdoption } from "./modules/workspace/workspace.startup.js";
import { runInWorkspace } from "./modules/workspace/workspace.context.js";

// A Cashfree SANDBOX test run (CRM_SANDBOX_MODE=true) refuses to start when it could reach production; any other process is unaffected.
assertSandboxProcess();

const app = express();

app.use(cors(createCorsOptions()));
app.use(helmet());
app.use(compression());
app.use(requestId);
// A safe line for every failed, slow or abandoned request (no query, ids, headers or bodies) - see middlewares/requestLog.ts.
const requestLog = createRequestLog();
app.use(requestLog);
app.post(webhookPath, googleLplWebhook);
// Shopify signs the exact bytes it sends, so this route reads the raw body. It must stay ahead of the JSON parser
// and the sanitizer, which would otherwise change what the signature is checked against.
app.use("/api/webhooks/shopify", express.raw({ type: "*/*", limit: "5mb" }), shopifyWebhookRoutes);
// AiSensy/Gupshup sign or token-authenticate the exact bytes they sent, same reason as Shopify above.
app.use("/api/webhooks/whatsapp", express.raw({ type: "*/*", limit: "5mb" }), whatsappWebhookRoutes);
// Cashfree signs the exact bytes it sends (re-serialised JSON would change decimal amounts and break the signature), and
// Shiprocket's body is recorded as received - both read the raw body, ahead of the JSON parser and the sanitizer.
app.use("/api/webhooks/cashfree", express.raw({ type: "*/*", limit: "5mb" }), cashfreeWebhookRoutes);
app.use("/api/webhooks/shiprocket", express.raw({ type: "*/*", limit: "5mb" }), shiprocketWebhookRoutes);
// Shiprocket Checkout's separate "Abandon Cart" webhook (a different product/dashboard from the AWB
// tracking webhook above) - authenticated by a shared secret header we chose ourselves, not a signature.
app.use("/api/webhooks/shiprocket/abandoned-cart", express.raw({ type: "*/*", limit: "5mb" }), shiprocketAbandonmentWebhookRoutes);
// AiSensy's separate "Project Webhook" feature (contact.*/message.*/payment.*/order.placed/
// lead_form.submitted) - distinct from /api/webhooks/whatsapp/aisensy above. No signature scheme is
// documented for it (see whatsapp.aisensy.webhook.config.ts), so this still reads the raw body only
// to support the CRM's own optional shared-token safeguard and exact-byte deduplication.
app.use("/api/webhooks/aisensy", express.raw({ type: "*/*", limit: "5mb" }), aisensyProjectWebhookRoutes);
// Official Meta WhatsApp Cloud API webhook - a distinct path from /api/webhooks/whatsapp/:provider
// above (that route's provider selection is synchronous/env-based; this one is DB-config-backed and
// async - see whatsapp.meta.webhook.routes.ts). Meta signs the exact bytes it sends, same reason as
// every other raw-body route here.
app.use("/api/webhooks/whatsapp-cloud", express.raw({ type: "*/*", limit: "5mb" }), whatsappMetaWebhookRoutes);

// The external AI calling agency's API: its own small JSON parser and error shape, authenticated by API key (see modules/agency). Before the CRM-wide parser and sanitiser so the payload reaches it untouched.
app.use("/api/agency", express.json({ limit: "32kb" }), createAgencyRoutes(), agencyJsonErrorHandler);
// The HRMS reporting API: read-only, GET only, authenticated by HRMS_INTEGRATION_API_KEY (X-HRMS-Key). Reads no body, so it sits before the CRM-wide parser (see modules/hrms).
app.use("/api/hrms/v1", createHrmsRouter());

app.use(
  express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  }),
);
app.use(sanitizeMiddleware);
// Remembers which errors of a request came from the database, so only those are ever reported as a database problem (utils/errorOrigin.ts). After the body parsers, before the routes.
app.use(trackErrorOrigin);

// Public legal pages required for Meta App publishing (HTML, no auth).
app.use(legalRoutes);

app.use("/api", routes);

app.use(notFoundHandler);
app.use(errorHandler);

// The AI Adoption side (its own tables, same code). Nothing happens unless AI_ADOPTION_DATABASE_URL is set, and a problem there never stops the main CRM.
await startAiAdoption(process.env, {
  onLateStart: () => {
    if (process.env.DISABLE_BACKGROUND_JOBS === "true") return;
    runInWorkspace("ai_adoption", resumeImportsOfThisSide).catch((error) => console.error("[lead-import] could not resume AI Adoption's interrupted imports:", error instanceof Error ? error.message : error));
  },
});

const PORT = process.env.PORT || 5000;
let bulkSender: LeadBulkSchedulerHandle | undefined;
const server = app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
  attendanceService.start();
  // Local development against a copy of live data: set DISABLE_BACKGROUND_JOBS=true so this machine never messages
  // customers, calls Shopify/Cashfree/Shiprocket, or re-processes webhooks the live server already handles.
  // Unset (the default, and in production) = every job runs exactly as before.
  if (process.env.DISABLE_BACKGROUND_JOBS === "true") {
    console.warn("[jobs] DISABLE_BACKGROUND_JOBS=true: webhook workers, schedulers, syncs and transcription are NOT running");
    return;
  }
  startShopifyWebhookWorker();
  startLplSync();
  startShopifyCatchUp();
  startShopifyCancelSync(); // Shopify cancellations -> CRM orders. On by default; SHOPIFY_CANCEL_SYNC_POLL_MINUTES=0 turns it off
  startWhatsAppWebhookWorker();
  startCashfreeWebhookWorker();
  startCashfreeReconciler();
  startIdempotencyPruneJob(); // opt-in (IDEMPOTENCY_PRUNE_HOURS); off by default
  startShiprocketWebhookWorker();
  startAbandonmentWebhookWorker();
  startAbandonmentReconcileJob(); // opt-in (ABANDONMENT_RECONCILE_MINUTES); off by default
  startAiSensyProjectWebhookWorker();
  startMetaWebhookWorker();
  startOmsForwardWorker(); // independent OMS forwarding; no-op when OMS_WHATSAPP_FORWARD_URL/SALES_CRM_FORWARD_SECRET aren't set
  startLifecycleAutomationScheduler();
  startCampaignScheduler();
  bulkSender = startLeadBulkScheduler(); // paced, resumable bulk template sends started from All Leads
  startFollowupSweeper(); // settles interrupted distributor follow-ups and resumes untried ones
  startReportAutomationScheduler(); // daily WhatsApp telecaller report (Admin / Manager automation)
  resumeInterruptedImports().then((n) => n > 0 && console.log(`[lead-import] resumed ${n} interrupted import(s)`)).catch((error) => console.error("[lead-import] could not resume interrupted imports:", error)); // continues file imports a restart cut short
  startAbandonedPoolSweep(); // retries unowned abandoned leads for the 24/7 pool (no-op while the pool is off)
  startCallTranscriptionWorker().catch((error) => console.error("[transcription] failed to start worker:", error));
  startRecordingExportWorker().catch((error) => console.error("[recording-export] failed to start worker:", error)); // background ZIP exports of call recordings (pg-boss)
  startRecordingExportMaintenance(); // deletes expired exports, re-queues ones whose worker disappeared
});

// Must stay above the proxy's idle time, or the proxy can reuse a connection Node is closing and answer 502 (see lib/httpServer.ts).
configureServerTimeouts(server);
// Restarts, crashes, a frozen event loop and high memory become visible in the host's log.
startProcessDiagnostics({ activeRequests: () => requestLog.activeCount() });

// Redeploys send SIGTERM: stop taking connections and give in-flight WhatsApp work (e.g. a report released by a reply) up to 10 s to finish, then exit.
installGracefulShutdown({ server, drain: async () => { await Promise.all([drainWhatsAppBackgroundWork(), bulkSender?.drain()]); await releaseRunningExports(); }, timeoutMs: 10_000 }); // exports running here go back to the queue at once
