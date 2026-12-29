import { jobInterval } from "@/lib/jobInterval.js";
import { isAiAdoption } from "@modules/workspace/workspace.context.js";
import { forEachWorkspace } from "@modules/workspace/workspace.jobs.js";
import { prisma } from "@/lib/prisma.js";
import type { DbClient } from "@/lib/leadScope.js";
import { ApiError } from "@/utils/apiError.js";
import { logger } from "@/utils/logger.js";
import { userFacingReason } from "../../utils/publicErrors.js";
import WhatsAppMessagingService from "./whatsapp.messaging.service.js";
import { OPTED_OUT_REASON, optedOutLeadIds } from "./whatsapp.opt-out.js";
import { isMarketingCategory, isMarketingLimitCode, marketingBlockedLeadIds, marketingLimitReason } from "./whatsapp.marketing-limit.js";

// The sender for All Leads bulk jobs. Guarantees:
//  - PACED: one send at a time, at least SEND_INTERVAL_MS apart (~10 per second), well inside Meta's limits.
//  - DURABLE: every recipient is a database row. A recipient is CLAIMED with a conditional update before Meta is called and finished right after, so a restart leaves at most a few CLAIMED rows,
//    which recoverStaleClaims() settles from the message log - a recipient whose message was already recorded is NEVER sent again.
//  - THROTTLE-AWARE: only a definite "rate limited" refusal is retried, after an exponential pause for the whole job. Any other failure is final for that recipient (a timeout / 5xx may have been
//    accepted by Meta, so it is not repeated: a duplicate message to a customer is worse than one reported failure).
//  - ISOLATED: one recipient's failure never stops the rest.
//  - ONE SENDER FOR BOTH SIDES: AI Adoption sends from the same number, so the scheduler gives the two sides turns (at most SLICE_BUDGET_MS each) instead of running them side by side.

export const SEND_INTERVAL_MS = 100;
export const SLICE_BUDGET_MS = 20_000;
export const STALE_CLAIM_MS = 2 * 60_000;
export const MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 10 * 60_000;

const RATE_LIMITED = /HTTP 429|rate.?limit|too many|throttl|\b(130429|131056|80007)\b/i;
export const isRateLimited = (text: string | null | undefined): boolean => RATE_LIMITED.test(text ?? "");
export const backoffMs = (step: number): number => Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, step), BACKOFF_MAX_MS);

export interface WorkerDeps {
  messaging?: WhatsAppMessagingService;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  intervalMs?: number;
  budgetMs?: number;
  /** Asked before every message: true ends the tick after the current one (shutdown). What is left stays PENDING. */
  stopping?: () => boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The first time a bulk template reaches a lead, its (single, existing) conversation is flagged as a distributor conversation. Later sends reuse the same row.
 *  AI Adoption has no Lead Distributors list: its bulk-sent chats stay in the normal Inbox, so there the conversation is created without the flag. */
export async function markDistributorConversation(db: DbClient, leadId: string, at: Date): Promise<void> {
  const distributorSince = isAiAdoption() ? null : at;
  await db.whatsAppConversation.createMany({ data: [{ leadId, provider: "META", distributorSince }], skipDuplicates: true });
  if (!distributorSince) return;
  await db.whatsAppConversation.updateMany({ where: { leadId, distributorSince: null }, data: { distributorSince: at } });
}

type Outcome = "SENT" | "SKIPPED" | "FAILED" | "THROTTLED";

interface Claimed {
  id: string;
  leadId: string;
  attempts: number;
  overrides: Record<string, string>;
}

async function claimOne(db: DbClient, campaignId: string, now: Date): Promise<Claimed | null> {
  const next = await db.whatsAppCampaignRecipient.findFirst({ where: { campaignId, status: "PENDING" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, leadId: true, attempts: true, overrides: true } });
  if (!next) return null;
  const won = await db.whatsAppCampaignRecipient.updateMany({ where: { id: next.id, status: "PENDING" }, data: { status: "CLAIMED", attemptedAt: now, attempts: { increment: 1 } } });
  if (won.count !== 1) return null; // another worker took it
  return { id: next.id, leadId: next.leadId, attempts: next.attempts + 1, overrides: (next.overrides as Record<string, string> | null) ?? {} };
}

async function settle(db: DbClient, id: string, data: { status: "SENT" | "SKIPPED" | "FAILED" | "PENDING"; messageId?: string | null; reason?: string | null }): Promise<void> {
  await db.whatsAppCampaignRecipient.update({ where: { id }, data: { status: data.status, ...(data.messageId !== undefined ? { whatsAppMessageId: data.messageId } : {}), failureReason: data.reason ?? null } });
}

async function sendOne(db: DbClient, messaging: WhatsAppMessagingService, job: { id: string; templateId: string; createdById: string; manualValues: Record<string, string>; marketing: boolean }, rec: Claimed, now: Date): Promise<Outcome> {
  try {
    // Asked again right before sending: the customer may have replied STOP since the job was created.
    if ((await optedOutLeadIds(db, [rec.leadId])).size > 0) {
      await settle(db, rec.id, { status: "SKIPPED", reason: OPTED_OUT_REASON });
      return "SKIPPED";
    }
    // Meta refused a marketing message to this person (131049) within the last 24 h: do not ask again, just report it. The rest of the job carries on.
    if (job.marketing && (await marketingBlockedLeadIds(db, [rec.leadId], now)).has(rec.leadId)) {
      await settle(db, rec.id, { status: "SKIPPED", reason: marketingLimitReason("Meta recently refused a marketing message to this number; it is held back and was not sent again") });
      return "SKIPPED";
    }
    const message = await messaging.sendTemplateAsBulk(job.createdById, { leadId: rec.leadId, templateId: job.templateId, manualValues: { ...job.manualValues, ...rec.overrides } });
    if (message.status === "FAILED") {
      // 131049 is a definite per-recipient refusal: recorded as FAILED with Meta's own words, never retried, never a reason to pause the job (checked before the throttle test on purpose).
      const stored = await db.whatsAppMessage.findUnique({ where: { id: message.id }, select: { errorCode: true } });
      if (isMarketingLimitCode(stored?.errorCode)) {
        await settle(db, rec.id, { status: "FAILED", messageId: message.id, reason: marketingLimitReason(message.errorMessage) });
        return "FAILED";
      }
      if (isRateLimited(message.errorMessage)) return "THROTTLED";
      await settle(db, rec.id, { status: "FAILED", messageId: message.id, reason: message.errorMessage ?? "Meta rejected this message" });
      return "FAILED";
    }
    await settle(db, rec.id, { status: "SENT", messageId: message.id });
    await markDistributorConversation(db, rec.leadId, now);
    return "SENT";
  } catch (error) {
    // An ApiError is an expected, already-descriptive refusal (no valid number, a variable that cannot be filled...): a clean skip.
    if (error instanceof ApiError) {
      await settle(db, rec.id, { status: "SKIPPED", reason: error.message });
      return "SKIPPED";
    }
    logger.error("WhatsApp bulk recipient failed unexpectedly", error);
    await settle(db, rec.id, { status: "FAILED", reason: userFacingReason(error, "Unexpected error while sending") });
    return "FAILED";
  }
}

/** Settles recipients a crashed/restarted worker left CLAIMED, from what was actually recorded - never by simply sending again. */
export async function recoverStaleClaims(db: DbClient, now: Date = new Date()): Promise<number> {
  const stale = await db.whatsAppCampaignRecipient.findMany({
    where: { status: "CLAIMED", attemptedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) }, campaign: { kind: "LEAD_BULK", status: "RUNNING" } },
    select: { id: true, leadId: true, attempts: true, attemptedAt: true, campaign: { select: { templateId: true } } },
    take: 500,
  });
  for (const r of stale) {
    const since = new Date((r.attemptedAt ?? now).getTime() - 1000);
    const message = await db.whatsAppMessage.findFirst({ where: { leadId: r.leadId, templateId: r.campaign.templateId, direction: "OUTBOUND", createdAt: { gte: since } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true, status: true, errorMessage: true, errorCode: true } });
    if (!message) await settle(db, r.id, { status: "PENDING" }); // never reached the message log: safe to send
    else if (message.status !== "FAILED") {
      await settle(db, r.id, { status: "SENT", messageId: message.id });
      await markDistributorConversation(db, r.leadId, now);
    } else if (isMarketingLimitCode(message.errorCode)) await settle(db, r.id, { status: "FAILED", messageId: message.id, reason: marketingLimitReason(message.errorMessage) });
    else if (isRateLimited(message.errorMessage) && r.attempts < MAX_ATTEMPTS) await settle(db, r.id, { status: "PENDING" });
    else await settle(db, r.id, { status: "FAILED", messageId: message.id, reason: message.errorMessage ?? "Meta rejected this message" });
  }
  return stale.length;
}

export interface TickResult {
  jobs: number;
  sent: number;
  skipped: number;
  failed: number;
  throttled: number;
  completed: number;
  recovered: number;
  /** Work remains and nothing is paused: run again right away. */
  more: boolean;
  /** Earliest time a paused job can continue. */
  resumeAt: Date | null;
}

export async function tickLeadBulk(db: DbClient = prisma, deps: WorkerDeps = {}): Promise<TickResult> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const interval = deps.intervalMs ?? SEND_INTERVAL_MS;
  const budget = deps.budgetMs ?? SLICE_BUDGET_MS;
  const messaging = deps.messaging ?? new WhatsAppMessagingService(db);
  const result: TickResult = { jobs: 0, sent: 0, skipped: 0, failed: 0, throttled: 0, completed: 0, recovered: 0, more: false, resumeAt: null };

  result.recovered = await recoverStaleClaims(db, now());

  const jobs = await db.whatsAppCampaign.findMany({ where: { kind: "LEAD_BULK", status: "RUNNING" }, orderBy: { createdAt: "asc" }, select: { id: true, templateId: true, createdById: true, config: true, pausedUntil: true, backoffStep: true, template: { select: { status: true, name: true, category: true } } } });
  const started = now().getTime();

  const mustEnd = () => now().getTime() - started >= budget || deps.stopping?.() === true;

  for (const job of jobs) {
    if (mustEnd()) {
      result.more = true;
      break;
    }
    if (job.pausedUntil && job.pausedUntil > now()) {
      result.resumeAt = !result.resumeAt || job.pausedUntil < result.resumeAt ? job.pausedUntil : result.resumeAt;
      continue;
    }
    result.jobs++;

    if (job.template.status !== "APPROVED" || !job.createdById) {
      // Meta paused/disabled the template mid-job (or its creator is gone): stop cleanly and say why; nothing more is sent.
      const failed = await db.whatsAppCampaign.updateMany({ where: { id: job.id, status: "RUNNING" }, data: { status: "FAILED", completedAt: now(), failureReason: job.template.status !== "APPROVED" ? `The template "${job.template.name}" is no longer approved (${job.template.status}); the rest were not sent.` : "The user who started this send no longer exists." } });
      if (failed.count === 1) await db.whatsAppCampaignRecipient.updateMany({ where: { campaignId: job.id, status: "PENDING" }, data: { status: "SKIPPED", failureReason: "The bulk send was stopped before this was sent" } });
      continue;
    }

    const cfg = (job.config as { manualValues?: Record<string, string> } | null) ?? {};
    const ctx = { id: job.id, templateId: job.templateId, createdById: job.createdById, manualValues: cfg.manualValues ?? {}, marketing: isMarketingCategory(job.template.category) };
    let step = job.backoffStep;
    let handled = 0;

    for (;;) {
      if (mustEnd()) {
        result.more = true;
        break;
      }
      if (handled > 0 && handled % 20 === 0) {
        const live = await db.whatsAppCampaign.findUnique({ where: { id: job.id }, select: { status: true } });
        if (live?.status !== "RUNNING") break; // cancelled meanwhile
      }
      const rec = await claimOne(db, job.id, now());
      if (!rec) break;
      const t0 = Date.now();
      const outcome = await sendOne(db, messaging, ctx, rec, now());
      handled++;

      if (outcome === "THROTTLED") {
        result.throttled++;
        if (rec.attempts >= MAX_ATTEMPTS) {
          await settle(db, rec.id, { status: "FAILED", reason: "Meta kept rate-limiting this message; it was not sent" });
          result.failed++;
        } else await settle(db, rec.id, { status: "PENDING" });
        const until = new Date(now().getTime() + backoffMs(step));
        step += 1;
        await db.whatsAppCampaign.update({ where: { id: job.id }, data: { pausedUntil: until, backoffStep: step } });
        result.resumeAt = !result.resumeAt || until < result.resumeAt ? until : result.resumeAt;
        break; // the whole job waits; the next tick resumes it
      }
      if (outcome === "SENT") {
        result.sent++;
        if (step !== 0) {
          step = 0;
          await db.whatsAppCampaign.update({ where: { id: job.id }, data: { backoffStep: 0, pausedUntil: null } });
        }
      } else if (outcome === "SKIPPED") result.skipped++;
      else result.failed++;

      const spent = Date.now() - t0;
      if (spent < interval) await sleep(interval - spent); // pacing
    }

    const open = await db.whatsAppCampaignRecipient.count({ where: { campaignId: job.id, status: { in: ["PENDING", "CLAIMED"] } } });
    if (open === 0) {
      const done = await db.whatsAppCampaign.updateMany({ where: { id: job.id, status: "RUNNING" }, data: { status: "COMPLETED", completedAt: now() } });
      if (done.count === 1) result.completed++;
    } else if (!(await isPaused(db, job.id, now()))) {
      const pending = await db.whatsAppCampaignRecipient.count({ where: { campaignId: job.id, status: "PENDING" } });
      if (pending > 0) result.more = true;
      else {
        // only in-flight (CLAIMED) rows remain, e.g. after a crash: look again when they can be settled, instead of polling
        const again = new Date(now().getTime() + 30_000);
        result.resumeAt = !result.resumeAt || again < result.resumeAt ? again : result.resumeAt;
      }
    }
  }
  return result;
}

async function isPaused(db: DbClient, id: string, at: Date): Promise<boolean> {
  const j = await db.whatsAppCampaign.findUnique({ where: { id }, select: { pausedUntil: true, status: true } });
  return !!j && (j.status !== "RUNNING" || (!!j.pausedUntil && j.pausedUntil > at));
}

export interface LeadBulkSchedulerHandle {
  tick: () => Promise<void>;
  stop: () => void;
  /** Stops, and waits for the message that is being sent: ended half-way, it could be sent a second time after the restart. */
  drain: () => Promise<void>;
}

let activeKick: (() => void) | null = null;
/** Called when a job is created: starts it within moments instead of waiting for the next sweep. No-op when the scheduler is not running (tests, background jobs disabled). */
export function kickLeadBulk(): void {
  activeKick?.();
}

const SWEEP_MS = 60_000;

export function startLeadBulkScheduler(): LeadBulkSchedulerHandle {
  let running = false;
  let kicked = false; // a job was created while a sweep was running: its side may already have had its turn
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void tick(), ms);
    timer.unref();
  };

  let work: Promise<void> = Promise.resolve();
  const tick = (): Promise<void> => (running || stopped ? Promise.resolve() : (work = run()));
  const run = async (): Promise<void> => {
    running = true;
    kicked = false;
    const sides = Object.values(await forEachWorkspace("WhatsApp bulk sweep", async () => {
      const r = await tickLeadBulk(prisma, { stopping: () => stopped });
      if (r.sent || r.skipped || r.failed || r.throttled || r.completed || r.recovered) logger.info(`WhatsApp bulk sweep: sent ${r.sent}, skipped ${r.skipped}, failed ${r.failed}, throttled ${r.throttled}, completed ${r.completed}, recovered ${r.recovered}`);
      return r;
    }));
    running = false;
    const resumeTimes = sides.flatMap((r) => (r.resumeAt ? [r.resumeAt.getTime()] : []));
    if (kicked || sides.some((r) => r.more)) schedule(200);
    else if (resumeTimes.length > 0) schedule(Math.max(1000, Math.min(...resumeTimes) - Date.now() + 250));
  };

  const sweep = jobInterval(() => void tick(), SWEEP_MS); // resumes interrupted jobs after a restart; goes quiet at night like the other sweeps
  sweep.unref();
  activeKick = () => {
    kicked = true;
    schedule(0);
  };
  schedule(5000); // pick up jobs a restart interrupted
  const stop = () => {
    stopped = true;
    activeKick = null;
    clearInterval(sweep);
    if (timer) clearTimeout(timer);
  };
  return { tick, stop, drain: () => (stop(), work) };
}
