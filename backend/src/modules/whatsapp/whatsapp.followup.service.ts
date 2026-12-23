import { prisma } from "@/lib/prisma.js";
import type { DbClient } from "@/lib/leadScope.js";
import { logger } from "@/utils/logger.js";
import { ApiError } from "@/utils/apiError.js";
import { ActivitySource, ActivityType } from "../../../generated/prisma/enums.js";
import { redactSecrets } from "./whatsapp.redact.js";
import type { InboundInteractive } from "./whatsapp.provider.js";
import WhatsAppMessagingService, { TEMPLATE_STATUS_MESSAGES } from "./whatsapp.messaging.service.js";
import { DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME, DISTRIBUTOR_INFO_TEMPLATE_NAME, DISTRIBUTOR_INTERESTED_LABEL, DISTRIBUTOR_INTERESTED_PAYLOAD } from "./whatsapp.distributor-templates.js";

// Distributor follow-up automation: the distributor taps "Yes, I'm Interested" -> the Distributor Information template is sent in the SAME conversation.
// Every step is durable (whatsapp_followup_runs): a run is created in the same transaction as the recorded button tap, so a repeated webhook delivery (which is dropped before this
// point) can never start a second one, and a restart picks up whatever was not yet tried. Once a send has been attempted it is never repeated automatically.

export const FLOW_DISTRIBUTOR_INFO = "DISTRIBUTOR_INFO";
/** A claimed run with no outcome after this long was interrupted mid-send. */
export const STALE_CLAIM_MS = 2 * 60_000;
/** A second tap within this window of an information message already sent does not send another. */
export const DUPLICATE_WINDOW_MS = 24 * 3_600_000;

const normalise = (s: string | null | undefined) => (s ?? "").replace(/[’‘`]/g, "'").trim().toLowerCase();

/** Is this tapped button the distributor's "Yes, I'm Interested"? By its stable payload; or, when Meta returned the label instead of a payload (a template sent without one), by the label - but only on a reply to our own follow-up template. */
export function isDistributorInterest(interactive: InboundInteractive | null | undefined, repliedToTemplateName?: string | null): boolean {
  if (!interactive) return false;
  if (interactive.payload === DISTRIBUTOR_INTERESTED_PAYLOAD) return true;
  return repliedToTemplateName === DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME && normalise(interactive.text) === normalise(DISTRIBUTOR_INTERESTED_LABEL) && (!interactive.payload || normalise(interactive.payload) === normalise(DISTRIBUTOR_INTERESTED_LABEL));
}

export interface RunOutcome {
  runId: string;
  status: "SENT" | "BLOCKED" | "FAILED" | "SKIPPED" | "NOT_PENDING";
  reason?: string;
}

/** Called from the same transaction that stores the button tap: the CRM activity and the (durable) run. Returns the new run id, or null if this tap already has one. */
export async function recordDistributorInterest(tx: DbClient, input: { leadId: string; messageId: string; text: string | null }): Promise<string | null> {
  // The tap makes this a distributor conversation: it leaves the common Inbox and appears under Lead Distributors, keeping its whole history (same conversation row, no copy). Only a conversation not already
  // flagged is touched, so the original flag time is kept and a repeat changes nothing.
  await tx.whatsAppConversation.updateMany({ where: { leadId: input.leadId, distributorSince: null }, data: { distributorSince: new Date() } });
  const { count } = await tx.whatsAppFollowupRun.createMany({
    data: [{ flow: FLOW_DISTRIBUTOR_INFO, leadId: input.leadId, triggerMessageId: input.messageId, templateName: DISTRIBUTOR_INFO_TEMPLATE_NAME }],
    skipDuplicates: true,
  });
  if (count === 0) return null;
  await tx.activity.create({
    data: {
      leadId: input.leadId,
      source: ActivitySource.WHATSAPP_WEBHOOK,
      type: ActivityType.WHATSAPP_DISTRIBUTOR_INTERESTED,
      referenceType: "WhatsAppMessage",
      referenceId: input.messageId,
      title: "Distributor showed interest on WhatsApp",
      description: `Tapped "${input.text ?? DISTRIBUTOR_INTERESTED_LABEL}" on the distributor follow-up message`,
    },
  });
  const run = await tx.whatsAppFollowupRun.findUniqueOrThrow({ where: { triggerMessageId: input.messageId }, select: { id: true } });
  return run.id;
}

export class WhatsAppFollowupService {
  constructor(
    private readonly db: DbClient = prisma,
    private readonly messaging: WhatsAppMessagingService = new WhatsAppMessagingService(db),
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async settle(runId: string, status: "SENT" | "BLOCKED" | "FAILED" | "SKIPPED", data: { reason?: string | null; outboundMessageId?: string | null } = {}): Promise<void> {
    await this.db.whatsAppFollowupRun.update({ where: { id: runId }, data: { status, reason: data.reason ?? null, outboundMessageId: data.outboundMessageId ?? null } });
  }

  private async block(run: { id: string; leadId: string }, reason: string, status: "BLOCKED" | "SKIPPED" = "BLOCKED"): Promise<RunOutcome> {
    await this.settle(run.id, status, { reason });
    if (status === "BLOCKED") {
      await this.db.activity.create({ data: { leadId: run.leadId, source: ActivitySource.SYSTEM, type: ActivityType.WHATSAPP_FOLLOWUP_BLOCKED, referenceType: "WhatsAppFollowupRun", referenceId: run.id, title: "Distributor information was not sent", description: reason } });
    }
    return { runId: run.id, status, reason };
  }

  /** Runs one follow-up. Safe to call any number of times and from any number of processes: only the call that moves the run from PENDING to CLAIMED does anything. */
  async processRun(runId: string): Promise<RunOutcome> {
    const claimed = await this.db.whatsAppFollowupRun.updateMany({ where: { id: runId, status: "PENDING" }, data: { status: "CLAIMED", claimedAt: this.now(), attempts: { increment: 1 } } });
    if (claimed.count === 0) return { runId, status: "NOT_PENDING" };
    const run = await this.db.whatsAppFollowupRun.findUniqueOrThrow({ where: { id: runId }, select: { id: true, leadId: true, templateName: true } });

    // Not approved (or not synced yet): blocked, shown in the CRM, and NOT retried - the distributor has to tap again after approval.
    const approved = await this.db.whatsAppTemplate.findFirst({ where: { provider: "META", name: run.templateName, status: "APPROVED" }, select: { id: true } });
    if (!approved) {
      const any = await this.db.whatsAppTemplate.findFirst({ where: { provider: "META", name: run.templateName }, orderBy: { createdAt: "desc" }, select: { status: true } });
      if (!any) return this.block(run, `The "${run.templateName}" template does not exist in the CRM yet, so the distributor information was not sent.`);
      const why = (TEMPLATE_STATUS_MESSAGES[any.status] ?? "It cannot be sent.").replace(/^This template/, `The "${run.templateName}" template`);
      return this.block(run, `${why} The distributor information was not sent, and will not be sent automatically later.`);
    }

    const lead = await this.db.lead.findUnique({ where: { id: run.leadId }, select: { id: true, workingStatus: true, normalizedMobile: true } });
    if (!lead || lead.workingStatus === "DEACTIVATED" || !lead.normalizedMobile) return this.block(run, "This lead is deactivated or has no WhatsApp number, so nothing was sent.");
    const optedOut = await this.db.communicationPreference.findFirst({ where: { leadId: lead.id, channel: "WHATSAPP", status: "OPTED_OUT" }, select: { id: true } });
    if (optedOut) return this.block(run, "This contact has opted out of WhatsApp messages, so nothing was sent.");

    // The information already went out recently (a second tap on the same button): do not send it again.
    const already = await this.db.whatsAppMessage.findFirst({ where: { leadId: lead.id, templateId: approved.id, direction: "OUTBOUND", status: { not: "FAILED" }, createdAt: { gte: new Date(this.now().getTime() - DUPLICATE_WINDOW_MS) } }, select: { id: true } });
    if (already) return this.block(run, "The distributor information was already sent to this contact in the last 24 hours.", "SKIPPED");

    try {
      const message = await this.messaging.sendTemplateAsAutomation({ leadId: lead.id, templateId: approved.id });
      if (message.status === "FAILED") {
        await this.settle(run.id, "FAILED", { reason: message.errorMessage ?? "WhatsApp did not accept the message", outboundMessageId: message.id });
        return { runId: run.id, status: "FAILED", reason: message.errorMessage ?? undefined };
      }
      await this.settle(run.id, "SENT", { outboundMessageId: message.id });
      return { runId: run.id, status: "SENT" };
    } catch (error) {
      // Refused before anything reached Meta (e.g. WhatsApp not configured, a variable with no value): safe to report, and still not retried automatically.
      if (error instanceof ApiError) return this.block(run, `${error.message} The distributor information was not sent.`);
      // Anything else may have happened after Meta accepted the message: leave the run CLAIMED so recoverStale() settles it from the message log - it is never sent a second time.
      logger.error("Distributor follow-up send ended unexpectedly", error instanceof Error ? redactSecrets(error.message) : "unknown");
      return { runId: run.id, status: "FAILED", reason: "interrupted" };
    }
  }

  /** A run left CLAIMED (the process stopped mid-send, or the message row could not be saved after Meta accepted it) is settled from what the message log shows. Never re-sends. */
  async recoverStale(): Promise<number> {
    const cutoff = new Date(this.now().getTime() - STALE_CLAIM_MS);
    const stale = await this.db.whatsAppFollowupRun.findMany({ where: { status: "CLAIMED", claimedAt: { lt: cutoff } }, select: { id: true, leadId: true, templateName: true, claimedAt: true } });
    for (const run of stale) {
      const message = await this.db.whatsAppMessage.findFirst({ where: { leadId: run.leadId, templateName: run.templateName, direction: "OUTBOUND", createdAt: { gte: run.claimedAt ?? cutoff } }, orderBy: { createdAt: "desc" }, select: { id: true, status: true, errorMessage: true } });
      if (message && message.status !== "FAILED") await this.settle(run.id, "SENT", { outboundMessageId: message.id });
      else if (message) await this.settle(run.id, "FAILED", { reason: message.errorMessage ?? "WhatsApp did not accept the message", outboundMessageId: message.id });
      else await this.settle(run.id, "FAILED", { reason: "The send was interrupted and its outcome is unknown. It was not repeated, to avoid messaging the distributor twice." });
    }
    return stale.length;
  }

  /** Runs that were recorded but never tried (the process stopped right after the button tap was saved). */
  async resumePending(limit = 20): Promise<number> {
    const pending = await this.db.whatsAppFollowupRun.findMany({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" }, take: limit, select: { id: true } });
    for (const run of pending) await this.processRun(run.id);
    return pending.length;
  }
}

const SWEEP_MS = 30_000;
/** Background sweep: settle interrupted sends and resume untried follow-ups. */
export function startFollowupSweeper(): { stop(): void } {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const tick = async () => {
    try {
      const svc = new WhatsAppFollowupService();
      await svc.recoverStale();
      await svc.resumePending();
    } catch (error) {
      logger.error("Distributor follow-up sweep failed", error instanceof Error ? error.message : String(error));
    }
    if (!stopped) timer = setTimeout(() => void tick(), SWEEP_MS);
  };
  timer = setTimeout(() => void tick(), 10_000);
  logger.info("WhatsApp distributor follow-up sweeper started");
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); } };
}
