import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import { logger } from "@/utils/logger.js";
import { publicMessage } from "../../utils/publicErrors.js";
import { isAiAdoption } from "../workspace/workspace.context.js";

// CallerDesk click_to_call_v2 — confirmed from account dashboard sample code.
// GET https://app.callerdesk.io/api/click_to_call_v2
//   ?calling_party_a=<agent number>      — rung first
//   &calling_party_b=<customer number>   — bridged in once agent picks up
//   &deskphone=<DID/deskphone on account, i.e. our VirtualNumber.number>
//   &authcode=<CallerDesk dashboard "API Key">
//   &call_from_did=1                     — always "1"
// Response: {"type":"success","message":"...","campid":<number>,"callerid":"<number>"}
// No call-id field is returned besides `campid` — that's what we use to correlate the
// later call-report webhook (`payload.campid`) back to this Call row.
const CALLERDESK_BASE_URL = process.env.CALLERDESK_BASE_URL ?? "https://app.callerdesk.io";
const CALLERDESK_AUTH_CODE = process.env.CALLERDESK_API_KEY;

/**
 * The agent number exactly as CallerDesk registers it: 10 digits, no country code. A profile phone is stored as typed ("+91 98xxxxxx01", "919800000001", "09800000001"), but CallerDesk matches the agent by the bare
 * 10-digit number and answers any other shape with "Agent on break/Inactive". Only these unambiguous forms are converted; anything else returns null and the call is refused BEFORE CallerDesk is contacted:
 *   - 10 digits                                   -> as is (what already works)
 *   - 91 + 10 digits, with or without a leading + -> the 10 digits (the remainder must start 6-9, an Indian mobile)
 *   - 0 + 10 digits (11 digits, no +)             -> the 10 digits (the remainder must start 6-9)
 * Spaces, dashes, dots and brackets are ignored; any other character, a + anywhere but the very start, or any other length is invalid. A leading + is only valid together with the 91 form.
 */
export function normalizeAgentNumber(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const compact = raw.trim().replace(/[\s().-]/g, "");
  const plus = compact.startsWith("+");
  const digits = plus ? compact.slice(1) : compact;
  if (!/^\d+$/.test(digits)) return null;
  if (digits.length === 10) return plus ? null : digits;
  if (digits.length === 12 && digits.startsWith("91") && /^[6-9]/.test(digits.slice(2))) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0") && !plus && /^[6-9]/.test(digits.slice(1))) return digits.slice(1);
  return null;
}

interface TriggerClickToCallInput {
  agentNumber: string;
  customerNumber: string;
  callerId: string;
  leadId: string;
}

interface TriggerClickToCallResult {
  providerCallId: string;
  raw: unknown;
}

export async function triggerClickToCall(input: TriggerClickToCallInput): Promise<TriggerClickToCallResult> {
  if (isAiAdoption()) throw new ApiError("CallerDesk is not available in AI Adoption", STATUS_CODES.FORBIDDEN);
  if (!CALLERDESK_AUTH_CODE) {
    throw new ApiError(publicMessage("CallerDesk is not configured"), STATUS_CODES.SERVER_ERROR);
  }

  // Checked before anything is sent: an agent number CallerDesk cannot match would only come back as a misleading "Agent on break/Inactive".
  const agentNumber = normalizeAgentNumber(input.agentNumber);
  if (!agentNumber) {
    throw new ApiError("Your profile phone number is not a valid 10-digit mobile number (for example 9876543210, or with +91). Ask an admin to correct it; the call was not placed.", STATUS_CODES.BAD_REQUEST);
  }

  const url = new URL("/api/click_to_call_v2", CALLERDESK_BASE_URL);
  url.searchParams.set("calling_party_a", agentNumber);
  url.searchParams.set("calling_party_b", input.customerNumber);
  url.searchParams.set("deskphone", input.callerId);
  url.searchParams.set("authcode", CALLERDESK_AUTH_CODE);
  url.searchParams.set("call_from_did", "1");

  const response = await fetch(url, { method: "GET" });
  const raw = await response.json().catch(() => null);

  if (!response.ok || (raw as { type?: string })?.type !== "success") {
    logger.error(`[callerdesk] click-to-call request failed status=${response.status}`, raw);
    // CallerDesk ANSWERED and refused the call (for example "Agent on break/Inactive. Call not allowed"): that is the caller's situation, not a server fault. It must reach the user as a 4xx with
    // the provider's reason - a 500 is replaced by the generic "Something went wrong on the server" and the user never learns the agent has to be set active on CallerDesk.
    const reason = (raw as { message?: unknown } | null)?.message;
    if (response.status < 500 && typeof reason === "string" && reason.trim()) {
      throw new ApiError(`The call was not placed: ${reason.trim().slice(0, 200)}`, STATUS_CODES.CONFLICT);
    }
    throw new ApiError("CallerDesk could not place the call right now. Please try again in a moment.", 502);
  }

  const campid = (raw as { campid?: string | number })?.campid;
  if (campid === undefined || campid === null) {
    logger.error("[callerdesk] click-to-call response missing campid", raw);
    throw new ApiError(publicMessage("CallerDesk did not return a call id"), STATUS_CODES.SERVER_ERROR);
  }

  return { providerCallId: String(campid), raw };
}
