import { prisma } from "@/lib/prisma.js";
import type { DbClient } from "@/lib/leadScope.js";
import { logger } from "@/utils/logger.js";
import { ApiError } from "@/utils/apiError.js";
import { ActivitySource, ActivityType } from "../../../generated/prisma/enums.js";
import { redactSecrets } from "./whatsapp.redact.js";
import type { InboundInteractive } from "./whatsapp.provider.js";
import WhatsAppMessagingService, { TEMPLATE_STATUS_MESSAGES } from "./whatsapp.messaging.service.js";
import { DISTRIBUTOR_FOLLOWUP_TEMPLATE_NAME, DISTRIBUTOR_INFO_TEMPLATE_NAME, DISTRIBUTOR_INTERESTED_LABEL, DISTRIBUTOR_INTERESTED_PAYLOAD } from "./whatsapp.distributor-templates.js";
import { forEachWorkspace } from "../workspace/workspace.jobs.js";
import { FLOW_DEMO, parseDemoDetails, quickReplyFlowByName, type QuickReplyFlow } from "./whatsapp.quickreply-flows.js";

// Distributor follow-up automation: the distributor taps "Yes, I'm Interested" -> the Distributor Information template is sent in the SAME conversation.
// Every step is durable (whatsapp_followup_runs): a run is created in the same transaction as the recorded button tap, so a repeated webhook delivery (which is dropped before this
// point) can never start a second one, and a restart picks up whatever was not yet tried. Once a send has been attempted it is never repeated automatically.

export const FLOW_DISTRIBUTOR_INFO = "DISTRIBUTOR_INFO";
/** A claimed run with no outcome after this long was interrupted mid-send. */
export const STALE_CLAIM_MS = 2 * 60_000;
/** A second tap within this window of an information message already sent does not send another. */
export const DUPLICATE_WINDOW_MS = 24 * 3_600_000;

const normalise = (s: string | null | undefined) => (s ?? "").replace(/[’‘`]/g, "'").trim().toLowerCase();
/** What a run sends, for messages: "distributor information", "registration confirmation", "free demo confirmation". */
const whatOf = (flow: string | undefined) => (flow ? quickReplyFlowByName(flow)?.what : undefined) ?? "distributor information";
const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** How long after the demo confirmation went out the customer's name-and-number reply is still taken as the demo details. */
export const DEMO_DETAILS_WINDOW_MS = 7 * 24 * 3_600_000;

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

/** Called from the same transaction that stores the button tap (so a repeated delivery, dropped before this point, can never run it twice): records what the customer chose
 *  ("Registration Interested" / "Demo Requested") on the lead's timeline and queues the one confirmation send. A demo request also gives the lead's owner (else the assigned manager) a task to coordinate it.
 *  Returns the new run id, or null if this tap already has one. */
export async function recordQuickReplySelection(tx: DbClient, input: { leadId: string; messageId: string; flow: QuickReplyFlow; text: string | null }): Promise<string | null> {
  const { flow } = input;
  const { count } = await tx.whatsAppFollowupRun.createMany({
    data: [{ flow: flow.flow, leadId: input.leadId, triggerMessageId: input.messageId, templateName: flow.replyTemplateName }],
    skipDuplicates: true,
  });
  if (count === 0) return null;
  const run = await tx.whatsAppFollowupRun.findUniqueOrThrow({ where: { triggerMessageId: input.messageId }, select: { id: true } });
  await tx.activity.create({
    data: {
      leadId: input.leadId,
      source: ActivitySource.WHATSAPP_WEBHOOK,
      type: ActivityType.NOTE,
      referenceType: "WhatsAppMessage",
      referenceId: input.messageId,
      title: flow.selection,
      description: `Tapped "${input.text ?? flow.label}" on the digital growth offer`,
      metadata: { kind: "QUICK_REPLY_SELECTION", selection: flow.selection, flow: flow.flow, button: flow.label, runId: run.id },
    },
  });
  if (flow.flow === FLOW_DEMO) {
    const lead = await tx.lead.findUnique({ where: { id: input.leadId }, select: { ownerId: true, assignedManagerId: true, firstName: true, lastName: true } });
    const assignee = lead?.ownerId ?? lead?.assignedManagerId ?? null;
    if (lead && assignee) {
      const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
      const task = await tx.task.create({
        data: { leadId: input.leadId, assignedToId: assignee, type: "FOLLOW_UP", title: `Coordinate free demo - ${name}`.slice(0, 200), description: "The customer asked to book a free demo on WhatsApp and was sent the demo details. Waiting for their name and contact number.", scheduledAt: new Date() },
        select: { id: true },
      });
      await tx.activity.create({ data: { leadId: input.leadId, source: ActivitySource.SYSTEM, type: ActivityType.TASK, referenceType: "Task", referenceId: task.id, title: "Demo coordination task created", description: "Assigned to the lead's owner", metadata: { runId: run.id } } });
    }
  }
  return run.id;
}

/** An inbound text reply after the free demo confirmation went out: if it carries a name and a valid mobile number, saves them against the lead (once per demo request) and adds them to the coordination task.
 *  Runs in the inbound-message transaction, so a repeated delivery never reaches it. Returns whether details were captured. */
export async function captureDemoDetails(tx: DbClient, input: { leadId: string; messageId: string; text: string | null; at: Date }): Promise<boolean> {
  const details = parseDemoDetails(input.text);
  if (!details) return false;
  const run = await tx.whatsAppFollowupRun.findFirst({ where: { leadId: input.leadId, flow: FLOW_DEMO, status: "SENT", createdAt: { gte: new Date(input.at.getTime() - DEMO_DETAILS_WINDOW_MS) } }, orderBy: { createdAt: "desc" }, select: { id: true } });
  if (!run) return false;
  const captured = await tx.activity.findFirst({ where: { leadId: input.leadId, referenceType: "WhatsAppFollowupRun", referenceId: run.id }, select: { id: true } });
  if (captured) return false;

  const summary = `Name: ${details.name ?? "not given"} | Contact: ${details.contact}`;
  await tx.activity.create({
    data: {
      leadId: input.leadId,
      source: ActivitySource.WHATSAPP_WEBHOOK,
      type: ActivityType.NOTE,
      referenceType: "WhatsAppFollowupRun",
      referenceId: run.id,
      title: "Free demo details received",
      description: summary,
      metadata: { kind: "DEMO_DETAILS", name: details.name, contact: details.contact, messageId: input.messageId, text: (input.text ?? "").slice(0, 1000) },
    },
  });

  // A lead the inbox created from the bare WhatsApp number has the number as its name: replace that with the real name. A lead that already has a name is never renamed.
  const lead = await tx.lead.findUnique({ where: { id: input.leadId }, select: { firstName: true, mobile: true } });
  if (lead && details.name && /^\+?\d[\d\s-]*$/.test(lead.firstName.trim())) {
    const [first, ...rest] = details.name.split(" ");
    await tx.lead.update({ where: { id: input.leadId }, data: { firstName: first!.slice(0, 100), lastName: rest.join(" ").slice(0, 100) || null } });
  }

  const taskActivity = await tx.activity.findFirst({ where: { leadId: input.leadId, type: ActivityType.TASK, referenceType: "Task", metadata: { path: ["runId"], equals: run.id } }, select: { referenceId: true } });
  if (taskActivity?.referenceId) {
    await tx.task.updateMany({ where: { id: taskActivity.referenceId, status: "PENDING" }, data: { description: `The customer asked to book a free demo on WhatsApp.\n${summary}` } });
  }
  return true;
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

  private async block(run: { id: string; leadId: string; flow?: string }, reason: string, status: "BLOCKED" | "SKIPPED" = "BLOCKED"): Promise<RunOutcome> {
    await this.settle(run.id, status, { reason });
    if (status === "BLOCKED") {
      await this.db.activity.create({ data: { leadId: run.leadId, source: ActivitySource.SYSTEM, type: ActivityType.WHATSAPP_FOLLOWUP_BLOCKED, referenceType: "WhatsAppFollowupRun", referenceId: run.id, title: `${capitalise(whatOf(run.flow))} was not sent`, description: reason } });
    }
    return { runId: run.id, status, reason };
  }

  /** Runs one follow-up. Safe to call any number of times and from any number of processes: only the call that moves the run from PENDING to CLAIMED does anything. */
  async processRun(runId: string): Promise<RunOutcome> {
    const claimed = await this.db.whatsAppFollowupRun.updateMany({ where: { id: runId, status: "PENDING" }, data: { status: "CLAIMED", claimedAt: this.now(), attempts: { increment: 1 } } });
    if (claimed.count === 0) return { runId, status: "NOT_PENDING" };
    const run = await this.db.whatsAppFollowupRun.findUniqueOrThrow({ where: { id: runId }, select: { id: true, leadId: true, templateName: true, flow: true } });
    const what = whatOf(run.flow);

    // Not approved (or not synced yet): blocked, shown in the CRM, and NOT retried - the distributor has to tap again after approval.
    const approved = await this.db.whatsAppTemplate.findFirst({ where: { provider: "META", name: run.templateName, status: "APPROVED" }, select: { id: true } });
    if (!approved) {
      const any = await this.db.whatsAppTemplate.findFirst({ where: { provider: "META", name: run.templateName }, orderBy: { createdAt: "desc" }, select: { status: true } });
      if (!any) return this.block(run, `The "${run.templateName}" template does not exist in the CRM yet, so the ${what} was not sent.`);
      const why = (TEMPLATE_STATUS_MESSAGES[any.status] ?? "It cannot be sent.").replace(/^This template/, `The "${run.templateName}" template`);
      return this.block(run, `${why} The ${what} was not sent, and will not be sent automatically later.`);
    }

    const lead = await this.db.lead.findUnique({ where: { id: run.leadId }, select: { id: true, workingStatus: true, normalizedMobile: true } });
    if (!lead || lead.workingStatus === "DEACTIVATED" || !lead.normalizedMobile) return this.block(run, "This lead is deactivated or has no WhatsApp number, so nothing was sent.");
    const optedOut = await this.db.communicationPreference.findFirst({ where: { leadId: lead.id, channel: "WHATSAPP", status: "OPTED_OUT" }, select: { id: true } });
    if (optedOut) return this.block(run, "This contact has opted out of WhatsApp messages, so nothing was sent.");

    // The information already went out recently (a second tap on the same button): do not send it again.
    const already = await this.db.whatsAppMessage.findFirst({ where: { leadId: lead.id, templateId: approved.id, direction: "OUTBOUND", status: { not: "FAILED" }, createdAt: { gte: new Date(this.now().getTime() - DUPLICATE_WINDOW_MS) } }, select: { id: true } });
    if (already) return this.block(run, `${capitalise(what)} was already sent to this contact in the last 24 hours.`, "SKIPPED");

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
      if (error instanceof ApiError) return this.block(run, `${error.message} The ${what} was not sent.`);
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
/** One round, for both sides of the CRM: settle interrupted sends and resume untried follow-ups. */
export async function sweepFollowups(): Promise<void> {
  await forEachWorkspace("WhatsApp follow-up sweep", async () => {
    const svc = new WhatsAppFollowupService();
    await svc.recoverStale();
    await svc.resumePending();
  });
}

/** Background sweep: settle interrupted sends and resume untried follow-ups. */
export function startFollowupSweeper(): { stop(): void } {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const tick = async () => {
    try {
      await sweepFollowups();
    } catch (error) {
      logger.error("Distributor follow-up sweep failed", error instanceof Error ? error.message : String(error));
    }
    if (!stopped) timer = setTimeout(() => void tick(), SWEEP_MS);
  };
  timer = setTimeout(() => void tick(), 10_000);
  logger.info("WhatsApp distributor follow-up sweeper started");
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); } };
}
