import { bucketToday } from "@/lib/leadBucket.js";
import { prisma } from "@/lib/prisma.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { logger } from "@/utils/logger.js";
import { triggerClickToCall } from "./callerdesk.client.js";
import { ApplicationStatus, CallDirection, CallStatus, VirtualNumberStatus, ActivityType, Role, TaskType, WorkStatus, UserStatus } from "../../../generated/prisma/enums.js";
import { OUTCOME_APPLICATION_STATUS, OUTCOME_LEAD_STATUS } from "./calling.outcomes.js";
import { completePendingFollowUps, parseFollowUpAt, scheduleFollowUp } from "../tasks/tasks.followup.js";
import { enqueueTranscription } from "./calling.transcription.js";
import { attendanceService } from "../attendance/attendance.service.js";
import { ENDED_CALL_STATUSES } from "../attendance/attendance.constants.js";
import type {
  CallerDeskWebhookPayload,
  ClickToCallResult,
  VirtualNumberSummary,
  CreateVirtualNumberBody,
  UpdateVirtualNumberBody,
  SubmitCallOutcomeBody,
} from "./calling.types.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { userFacingReason } from "../../utils/publicErrors.js";

const PROVIDER = "CALLERDESK";

// CallerDesk's webhook `Status` values mapped to our CallStatus enum. Confirmed from real webhook
// traffic (2026-09-25): a `live_call` ping fires "Transferring Call to Agent" right after the agent's
// own leg picks up (call now dialing the customer), then "Picked" once the customer's leg picks up;
// the final `call_report` sends "ANSWER". The rest below are still guesses pending real samples.
const STATUS_MAP: Record<string, CallStatus> = {
  answer: CallStatus.COMPLETED,
  answered: CallStatus.COMPLETED,
  "agent engaged": CallStatus.AGENT_ANSWERED,
  "transferring call to agent": CallStatus.RINGING_CUSTOMER,
  picked: CallStatus.CONNECTED,
  busy: CallStatus.BUSY,
  abandonment: CallStatus.NO_ANSWER,
  cancel: CallStatus.FAILED,
  // Hangup-style values a live_call ping may carry when either side cuts the call. Unconfirmed
  // guesses - the warn log in mapWebhookStatus prints the real string if one still slips through.
  hangup: CallStatus.COMPLETED,
  "customer hangup": CallStatus.COMPLETED,
  "agent hangup": CallStatus.COMPLETED,
  completed: CallStatus.COMPLETED,
  disconnected: CallStatus.COMPLETED,
  "no answer": CallStatus.NO_ANSWER,
  noanswer: CallStatus.NO_ANSWER,
};

const TERMINAL_STATUSES: ReadonlySet<CallStatus> = new Set([
  CallStatus.COMPLETED,
  CallStatus.NO_ANSWER,
  CallStatus.BUSY,
  CallStatus.NOT_REACHABLE,
  CallStatus.FAILED,
]);

// Fallback when the raw Status string doesn't match anything in STATUS_MAP. Only ever guesses a
// *terminal* status (COMPLETED/FAILED) for the final call_report — never for a mid-call `live_call`
// ping, which by definition isn't over yet and has no duration/recording to judge by regardless.
// Getting this wrong is exactly what happened before this comment was added: enabling Live Call sent
// an unrecognized mid-call Status with no recording yet, and the old fallback guessed FAILED on a
// call that was still ringing and went on to connect fine.
// Returns null when a live_call ping is unrecognized — nothing safe to record, so the caller skips
// the update rather than guess.
function mapWebhookStatus(status: string | undefined, isFinalReport: boolean, hasSignalOfConnection: boolean): CallStatus | null {
  if (status) {
    const normalized = status.trim().toLowerCase();
    const mapped = STATUS_MAP[normalized];
    if (mapped) return mapped;
    // Real final-report values look like "cancel-Customer" (customer cut/never picked up).
    // "cancel-Customer" / "cancel-Agent": someone hung up before any conversation - no answer either way.
    if (isFinalReport && normalized.startsWith("cancel")) {
      return hasSignalOfConnection ? CallStatus.COMPLETED : CallStatus.NO_ANSWER;
    }
    logger.warn(`[callerdesk] unrecognized webhook Status="${status}" (${isFinalReport ? "call_report" : "live_call"})`);
  }
  if (!isFinalReport) return null;
  return hasSignalOfConnection ? CallStatus.COMPLETED : CallStatus.FAILED;
}

function toSeconds(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

class CallingService {
  private async getLeadOrThrow(leadId: string) {
    const lead = await prisma.lead.findUnique({ where: { id: leadId } });
    if (!lead) throw new ApiError("Lead not found", STATUS_CODES.NOT_FOUND);
    return lead;
  }

  async listActiveVirtualNumbers(): Promise<VirtualNumberSummary[]> {
    return prisma.virtualNumber.findMany({
      where: { status: VirtualNumberStatus.ACTIVE },
      select: { id: true, number: true, displayName: true, provider: true },
      orderBy: { displayName: "asc" },
    });
  }

  async listVirtualNumbers() {
    return prisma.virtualNumber.findMany({ orderBy: { createdAt: "desc" } });
  }

  private async getVirtualNumberOrThrow(id: string) {
    const virtualNumber = await prisma.virtualNumber.findUnique({ where: { id } });
    if (!virtualNumber) throw new ApiError("Virtual number not found", STATUS_CODES.NOT_FOUND);
    return virtualNumber;
  }

  async createVirtualNumber(data: CreateVirtualNumberBody) {
    const existing = await prisma.virtualNumber.findUnique({ where: { number: data.number } });
    if (existing) throw new ApiError("A virtual number with this number already exists", STATUS_CODES.CONFLICT);

    return prisma.virtualNumber.create({
      data: {
        number: data.number,
        displayName: data.displayName,
        provider: data.provider,
        providerNumberId: data.providerNumberId,
        groupId: data.groupId,
      },
    });
  }

  async updateVirtualNumber(id: string, data: UpdateVirtualNumberBody) {
    await this.getVirtualNumberOrThrow(id);
    return prisma.virtualNumber.update({
      where: { id },
      data: {
        displayName: data.displayName,
        provider: data.provider,
        providerNumberId: data.providerNumberId,
        groupId: data.groupId,
        status: data.status as VirtualNumberStatus | undefined,
      },
    });
  }

  async deleteVirtualNumber(id: string) {
    await this.getVirtualNumberOrThrow(id);
    const inUse = await prisma.call.findFirst({ where: { virtualNumberId: id } });
    if (inUse) {
      throw new ApiError("Virtual number has call history and can't be deleted — deactivate it instead", STATUS_CODES.CONFLICT);
    }
    await prisma.virtualNumber.delete({ where: { id } });
  }

  async initiateCall(user: AuthUser, leadId: string, virtualNumberId: string): Promise<ClickToCallResult> {
    const lead = await this.getLeadOrThrow(leadId);
    if (!lead.mobile) {
      throw new ApiError("Lead has no phone number", STATUS_CODES.BAD_REQUEST);
    }

    const agent = await prisma.user.findUnique({ where: { id: user.id } });
    if (!agent?.phone) {
      throw new ApiError("Your profile has no phone number configured", STATUS_CODES.BAD_REQUEST);
    }

    // An inactive user may keep reading their call history, but cannot start a call.
    if (agent.status !== UserStatus.ACTIVE) {
      throw new ApiError("Your account is not active, so you cannot place calls", STATUS_CODES.FORBIDDEN);
    }

    const virtualNumber = await prisma.virtualNumber.findUnique({ where: { id: virtualNumberId } });
    if (!virtualNumber || virtualNumber.status !== VirtualNumberStatus.ACTIVE) {
      throw new ApiError("Virtual number not found or inactive", STATUS_CODES.BAD_REQUEST);
    }

    const call = await prisma.call.create({
      data: {
        leadId: lead.id,
        agentId: agent.id,
        virtualNumberId: virtualNumber.id,
        provider: PROVIDER,
        direction: CallDirection.OUTBOUND,
        status: CallStatus.INITIATED,
        agentNumber: agent.phone,
        customerNumber: lead.mobile,
        startedAt: new Date(),
      },
    });

    try {
      const { providerCallId } = await triggerClickToCall({
        agentNumber: agent.phone,
        customerNumber: lead.mobile,
        callerId: virtualNumber.number,
        leadId: lead.id,
      });

      const updated = await prisma.call.update({
        where: { id: call.id },
        data: { providerCallId, status: CallStatus.RINGING_AGENT },
      });

      await prisma.activity.create({
        data: {
          leadId: lead.id,
          actorId: agent.id,
          type: ActivityType.CALL,
          referenceType: "CALL",
          referenceId: call.id,
          title: "Call initiated",
          description: `${agent.name} called ${lead.mobile} via ${virtualNumber.displayName ?? virtualNumber.number}`,
        },
      });

      // Shift tracking must never break calling.
      attendanceService
        .setSystemStatus(agent.id, WorkStatus.ON_CALL)
        .catch((e) => logger.error("[attendance] could not set ON_CALL", e));

      return { callId: updated.id, status: updated.status };
    } catch (error: any) {
      await prisma.call.update({
        where: { id: call.id },
        data: { status: CallStatus.FAILED, notes: userFacingReason(error, "Failed to initiate call") },
      });
      throw error;
    }
  }

  async listCallsForLead(user: AuthUser, leadId: string) {
    const lead = await this.getLeadOrThrow(leadId);

    if (user.role === Role.MANAGER && lead.assignedManagerId !== user.id) {
      throw new ApiError("Lead not found", STATUS_CODES.NOT_FOUND);
    }
    if (user.role === Role.SALESPERSON && lead.ownerId !== user.id) {
      throw new ApiError("Lead not found", STATUS_CODES.NOT_FOUND);
    }

    const calls = await prisma.call.findMany({
      where: { leadId },
      include: {
        agent: { select: { id: true, name: true } },
        recording: true,
        transcript: { select: { transcriptText: true, diarizedText: true, status: true } },
        outcome: { select: { id: true, name: true, code: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // Salespersons see their own call log (status, duration) but can't hear the recording or read
    // the transcript — only managers/admins can, same gate as the recording itself.
    if (user.role === Role.SALESPERSON) {
      return calls.map((call) => ({
        ...call,
        recording: call.recording ? { ...call.recording, recordingUrl: null } : null,
        transcript: null,
      }));
    }
    return calls;
  }

  // Manager/admin-only, same gate as the recording/transcript fields in listCallsForLead - backs the
  // transcript SSE stream's initial check and its authorization (a call this user can't see a
  // transcript for also isn't one they should be allowed to open a stream for).
  async getTranscriptForCall(user: AuthUser, callId: string) {
    if (user.role === Role.SALESPERSON || user.role === Role.RECRUITER) throw new ApiError("Call not found", STATUS_CODES.NOT_FOUND);

    const call = await prisma.call.findUnique({ where: { id: callId }, include: { lead: true, transcript: true } });
    if (!call) throw new ApiError("Call not found", STATUS_CODES.NOT_FOUND);
    // A recruiter call (no lead) is only visible to admin/HR.
    if (user.role === Role.MANAGER && (!call.lead || call.lead.assignedManagerId !== user.id)) {
      throw new ApiError("Call not found", STATUS_CODES.NOT_FOUND);
    }

    return call.transcript;
  }

  async listCallOutcomes() {
    return prisma.callOutcome.findMany({
      where: { isActive: true },
      select: { id: true, name: true, code: true, category: true, requiresFollowup: true, requiresNote: true },
      orderBy: { createdAt: "asc" },
    });
  }

  // The note (and the status it drives) is what a salesperson fills in by hand once the call is
  // actually over - this never runs off the CallerDesk webhook, which only knows connection state,
  // never what was actually said.
  async submitCallOutcome(user: AuthUser, callId: string, data: SubmitCallOutcomeBody) {
    const call = await prisma.call.findUnique({ where: { id: callId }, include: { lead: true, application: true } });
    if (!call) throw new ApiError("Call not found", STATUS_CODES.NOT_FOUND);

    if (call.application) return this.submitApplicationCallOutcome(user, call, call.application, data);

    const lead = call.lead;
    if (!lead || user.role === Role.RECRUITER || user.role === Role.HR) throw new ApiError("Call not found", STATUS_CODES.NOT_FOUND);
    if (user.role === Role.MANAGER && lead.assignedManagerId !== user.id) {
      throw new ApiError("Call not found", STATUS_CODES.NOT_FOUND);
    }
    if (user.role === Role.SALESPERSON && lead.ownerId !== user.id) {
      throw new ApiError("Call not found", STATUS_CODES.NOT_FOUND);
    }
    if (user.role === Role.SALESPERSON && call.agentId !== user.id) {
      throw new ApiError(
        "You cannot modify feedback or notes from another salesperson. This record is read-only.",
        STATUS_CODES.FORBIDDEN
      );
    }

    const outcome = await prisma.callOutcome.findUnique({ where: { id: data.outcomeId } });
    if (!outcome || !outcome.isActive) throw new ApiError("Unknown call outcome", STATUS_CODES.BAD_REQUEST);
    if (outcome.requiresNote && !data.notes?.trim()) {
      throw new ApiError(`A note is required for "${outcome.name}"`, STATUS_CODES.BAD_REQUEST);
    }

    const newStatus = OUTCOME_LEAD_STATUS[outcome.code];
    // Call back / follow up outcomes need a time to remind the salesperson at.
    const followUpAt = outcome.requiresFollowup ? parseFollowUpAt(data.followUpAt, outcome.name.toLowerCase()) : null;

    await prisma.$transaction(async (tx) => {
      await tx.call.update({ where: { id: callId }, data: { outcomeId: outcome.id, notes: data.notes?.trim() || null } });

      // This call answers whatever reminder was pending on the lead; a new one replaces it if needed.
      await completePendingFollowUps(tx, lead.id);
      if (followUpAt) {
        await scheduleFollowUp(tx, {
          leadId: lead.id,
          leadName: [lead.firstName, lead.lastName].filter(Boolean).join(" "),
          assignedToId: lead.ownerId ?? user.id,
          actor: { id: user.id, role: user.role },
          type: newStatus === "CALL_BACK" ? TaskType.CALLBACK : TaskType.FOLLOW_UP,
          scheduledAt: followUpAt,
          note: data.notes,
        });
      }

      if (newStatus && newStatus !== lead.workingStatus) {
        await tx.lead.update({ where: { id: lead.id }, data: { workingStatus: newStatus } });
      }

      // Any disposition counts as working the lead: it leaves the owner's daily bucket for today.
      if (user.role === Role.SALESPERSON) {
        await tx.lead.updateMany({ where: { id: lead.id, bucketDate: bucketToday(), bucketDoneAt: null }, data: { bucketDoneAt: new Date() } });
      }

      await tx.activity.create({
        data: {
          leadId: lead.id,
          actorId: user.id,
          actorRole: user.role,
          type: ActivityType.STATUS_CHANGE,
          referenceType: "CALL",
          referenceId: callId,
          title: `Call outcome: ${outcome.name}`,
          description: data.notes?.trim() || undefined,
        },
      });
    });

    return prisma.call.findUnique({
      where: { id: callId },
      include: { agent: { select: { id: true, name: true } }, recording: true, outcome: true },
    });
  }

  // ---- Recruitment: calls on a job application (the recruiter equivalent of a lead call) ----

  private async getApplicationForUserOrThrow(user: AuthUser, applicationId: string) {
    const application = await prisma.application.findUnique({ where: { id: applicationId } });
    // 404 rather than 403 so an application someone else holds is indistinguishable from a missing one.
    if (!application) throw new ApiError("Application not found", STATUS_CODES.NOT_FOUND);
    if (user.role === Role.RECRUITER && application.recruiterId !== user.id) {
      throw new ApiError("Application not found", STATUS_CODES.NOT_FOUND);
    }
    return application;
  }

  async initiateApplicationCall(user: AuthUser, applicationId: string, virtualNumberId: string): Promise<ClickToCallResult> {
    const application = await this.getApplicationForUserOrThrow(user, applicationId);
    if (user.role !== Role.RECRUITER) throw new ApiError("Only the assigned recruiter can call an applicant", STATUS_CODES.FORBIDDEN);

    const agent = await prisma.user.findUnique({ where: { id: user.id } });
    if (!agent?.phone) {
      throw new ApiError("Your profile has no phone number configured", STATUS_CODES.BAD_REQUEST);
    }

    const virtualNumber = await prisma.virtualNumber.findUnique({ where: { id: virtualNumberId } });
    if (!virtualNumber || virtualNumber.status !== VirtualNumberStatus.ACTIVE) {
      throw new ApiError("Virtual number not found or inactive", STATUS_CODES.BAD_REQUEST);
    }

    const call = await prisma.call.create({
      data: {
        applicationId: application.id,
        agentId: agent.id,
        virtualNumberId: virtualNumber.id,
        provider: PROVIDER,
        direction: CallDirection.OUTBOUND,
        status: CallStatus.INITIATED,
        agentNumber: agent.phone,
        customerNumber: application.mobile,
        startedAt: new Date(),
      },
    });

    try {
      const { providerCallId } = await triggerClickToCall({
        agentNumber: agent.phone,
        customerNumber: application.mobile,
        callerId: virtualNumber.number,
        leadId: application.id,
      });

      const updated = await prisma.call.update({
        where: { id: call.id },
        data: { providerCallId, status: CallStatus.RINGING_AGENT },
      });

      attendanceService
        .setSystemStatus(agent.id, WorkStatus.ON_CALL)
        .catch((e) => logger.error("[attendance] could not set ON_CALL", e));

      return { callId: updated.id, status: updated.status };
    } catch (error: any) {
      await prisma.call.update({
        where: { id: call.id },
        data: { status: CallStatus.FAILED, notes: userFacingReason(error, "Failed to initiate call") },
      });
      throw error;
    }
  }

  async listCallsForApplication(user: AuthUser, applicationId: string) {
    await this.getApplicationForUserOrThrow(user, applicationId);
    const calls = await prisma.call.findMany({
      where: { applicationId },
      include: {
        agent: { select: { id: true, name: true } },
        recording: true,
        outcome: { select: { id: true, name: true, code: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    // Recruiters see their call log but, like salespersons, can't play the recording back.
    if (user.role === Role.RECRUITER) {
      return calls.map((call) => ({ ...call, recording: call.recording ? { ...call.recording, recordingUrl: null } : null }));
    }
    return calls;
  }

  private async submitApplicationCallOutcome(
    user: AuthUser,
    call: { id: string; agentId: string },
    application: { id: string; status: ApplicationStatus; recruiterId: string | null },
    data: SubmitCallOutcomeBody,
  ) {
    if (user.role !== Role.RECRUITER || application.recruiterId !== user.id || call.agentId !== user.id) {
      throw new ApiError("Call not found", STATUS_CODES.NOT_FOUND);
    }

    const outcome = await prisma.callOutcome.findUnique({ where: { id: data.outcomeId } });
    if (!outcome || !outcome.isActive) throw new ApiError("Unknown call outcome", STATUS_CODES.BAD_REQUEST);
    if (outcome.requiresNote && !data.notes?.trim()) {
      throw new ApiError(`A note is required for "${outcome.name}"`, STATUS_CODES.BAD_REQUEST);
    }

    const newStatus = OUTCOME_APPLICATION_STATUS[outcome.code];
    const note = data.notes?.trim() || null;

    await prisma.$transaction(async (tx) => {
      await tx.call.update({ where: { id: call.id }, data: { outcomeId: outcome.id, notes: note } });
      await tx.application.update({
        where: { id: application.id },
        data: { ...(newStatus ? { status: newStatus } : {}), ...(note ? { notes: note } : {}) },
      });
    });

    return prisma.call.findUnique({
      where: { id: call.id },
      include: { agent: { select: { id: true, name: true } }, recording: true, outcome: true },
    });
  }

  verifyWebhookSecret(headers: Record<string, unknown>, query: Record<string, unknown>): boolean {
    const expected = process.env.CALLERDESK_WEBHOOK_SECRET;
    if (!expected) return true; // not configured yet — accept until a secret is set up
    const provided = headers["x-callerdesk-secret"] ?? query["secret"];
    return provided === expected;
  }

  /** Takes the lead out of its owner's daily bucket for today. Only the owner's own call counts, and only once. */
  private async markBucketWorked(leadId: string, agentId: string): Promise<void> {
    await prisma.lead.updateMany({ where: { id: leadId, ownerId: agentId, bucketDate: bucketToday(), bucketDoneAt: null }, data: { bucketDoneAt: new Date() } });
  }

  private async autoLogNoAnswer(callId: string, leadId: string | null, applicationId: string | null, agentId: string): Promise<void> {
    const outcome = await prisma.callOutcome.findFirst({ where: { code: "RINGING_NO_ANSWER", isActive: true } });
    if (!outcome) return;

    if (!leadId) {
      if (!applicationId) return;
      await prisma.$transaction(async (tx) => {
        await tx.call.update({ where: { id: callId }, data: { outcomeId: outcome.id } });
        await tx.application.update({ where: { id: applicationId }, data: { status: ApplicationStatus.RINGING } });
      });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.call.update({ where: { id: callId }, data: { outcomeId: outcome.id } });
      const newStatus = OUTCOME_LEAD_STATUS[outcome.code];
      if (newStatus) await tx.lead.update({ where: { id: leadId }, data: { workingStatus: newStatus } });
      await tx.activity.create({
        data: {
          leadId,
          actorId: agentId,
          type: ActivityType.STATUS_CHANGE,
          referenceType: "CALL",
          referenceId: callId,
          title: `Call outcome: ${outcome.name}`,
          description: "Logged automatically - call was not answered",
        },
      });
    });
  }

  async handleCallWebhook(payload: CallerDeskWebhookPayload): Promise<void> {
    // triggerClickToCall only gets `campid` back at dial time (no CallSid), so that's what
    // we stored as providerCallId — match on it first, falling back to CallSid in case a
    // future trigger response starts returning one instead.
    // A live_call ping with an empty campid is the early "ringing the agent" event (it fires before
    // the agent's leg picks up), so it must not match a call by CallSid and claim we're already
    // dialing the customer. Only the final report may fall back to CallSid.
    const providerCallId = payload.campid || (payload.type === "live_call" ? undefined : payload.CallSid);
    if (!providerCallId) {
      // Seen in real traffic for an early, pre-dial event that isn't about a call we've created yet -
      // harmless (the controller acks CallerDesk regardless), just not something to act on.
      logger.warn(`[callerdesk] webhook with no campid/CallSid — ignoring: ${JSON.stringify(payload)}`);
      return;
    }

    const call = await prisma.call.findFirst({ where: { provider: PROVIDER, providerCallId: String(providerCallId) } });
    if (!call) {
      logger.warn(`[callerdesk] webhook for unknown call id=${providerCallId} — ignoring`);
      return;
    }

    logger.info(`[callerdesk] webhook payload for call=${call.id}: ${JSON.stringify(payload)}`);

    // Only `call_report` is the final word on a call; anything else (live_call, or no `type` at all
    // on an older payload shape) is a mid-call ping and must never be allowed to guess COMPLETED/FAILED.
    const isFinalReport = payload.type !== "live_call";
    const durationSeconds = toSeconds(payload.CallDuration ?? payload.TalkDuration);
    // CallDuration includes ring time (58s on a call nobody picked up); only TalkDuration proves the
    // customer actually spoke. Recording URL is present even on unanswered calls, so it's no signal.
    const talkSeconds = toSeconds(payload.TalkDuration);
    const status = mapWebhookStatus(payload.Status, isFinalReport, Boolean(talkSeconds));
    if (status === null) {
      // An unrecognized live_call ping - nothing safe to record yet, wait for the next update.
      return;
    }

    // Webhooks can arrive out of order: a late live_call "Picked" must never drag an already-ended
    // call back to CONNECTED (the UI would show "On call…" forever). Only the final report may
    // revise a terminal call, e.g. to attach the recording and duration.
    if (!isFinalReport && TERMINAL_STATUSES.has(call.status)) {
      logger.info(`[callerdesk] ignoring late live_call ${status} for already-ended call=${call.id} (${call.status})`);
      return;
    }

    await prisma.call.update({
      where: { id: call.id },
      data: {
        status,
        // AGENT_ANSWERED is the agent's own leg; CONNECTED is the customer actually picking up -
        // both are genuinely "answered", COMPLETED just confirms it after the fact.
        answeredAt:
          status === CallStatus.COMPLETED || status === CallStatus.AGENT_ANSWERED || status === CallStatus.CONNECTED
            ? new Date()
            : call.answeredAt,
        endedAt: payload.EndTime ? new Date(payload.EndTime) : call.endedAt,
        durationSeconds: durationSeconds ?? call.durationSeconds,
      },
    });

    if (ENDED_CALL_STATUSES.has(status)) {
      attendanceService
        .restoreFromCall(call.agentId)
        .catch((e) => logger.error("[attendance] could not restore status after call", e));
    }

    // Any finished call attempt - answered or not, with or without a saved disposition - means the owner worked the lead today.
    if (isFinalReport && call.leadId) {
      await this.markBucketWorked(call.leadId, call.agentId).catch((e) => logger.error("[bucket] could not mark lead as worked", e));
    }

    // Nobody spoke, so there's nothing for the salesperson to log: record "Ringing / no answer" for them.
    if (isFinalReport && status === CallStatus.NO_ANSWER && !call.outcomeId) {
      await this.autoLogNoAnswer(call.id, call.leadId, call.applicationId, call.agentId).catch((e) =>
        logger.error("[callerdesk] could not auto-log no-answer outcome", e)
      );
    }

    if (payload.CallRecordingUrl) {
      await prisma.callRecording.upsert({
        where: { callId: call.id },
        create: { callId: call.id, recordingUrl: payload.CallRecordingUrl, durationSeconds },
        update: { recordingUrl: payload.CallRecordingUrl, durationSeconds },
      });
      // Fire-and-forget: queues the job and returns immediately, so this webhook's response never
      // waits on transcription (which happens off-request - see calling.transcription.ts).
      void enqueueTranscription(call.id);
    }

    // Recruiter calls have no lead, so nothing to put on a lead's activity timeline.
    if (!call.leadId) return;

    await prisma.activity.create({
      data: {
        leadId: call.leadId,
        actorId: call.agentId,
        type: ActivityType.CALL,
        referenceType: "CALL",
        referenceId: call.id,
        title: `Call ${status.toLowerCase().replace("_", " ")}`,
        description: [
          durationSeconds ? `Duration: ${durationSeconds}s` : null,
          payload.CallRecordingUrl ? `Recording: ${payload.CallRecordingUrl}` : null,
        ]
          .filter(Boolean)
          .join(" · ") || undefined,
      },
    });
  }
}

export default CallingService;
