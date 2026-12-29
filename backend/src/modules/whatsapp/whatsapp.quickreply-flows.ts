import type { InboundInteractive } from "./whatsapp.provider.js";

// Quick-reply automation for the digital growth offer: the customer taps a button on the initial template and the matching confirmation template is sent in the same conversation.
// Template NAMES only (never Meta template ids): the send looks the APPROVED template up by name in the CRM's synced templates, so nothing here can send an unapproved template.

export const DIGITAL_GROWTH_TEMPLATE_NAME = "digital_growth_offer_1";

export interface QuickReplyFlow {
  /** whatsapp_followup_runs.flow */
  flow: string;
  /** The button's exact label on the initial template. */
  label: string;
  /** The stable payload to send with the button (Meta hands it back on the tap). */
  payload: string;
  /** The approved Meta template sent in answer. */
  replyTemplateName: string;
  /** What the customer chose, as shown on the lead's timeline. */
  selection: string;
  /** Used in "<what> was not sent" messages. */
  what: string;
}

export const FLOW_REGISTRATION = "QR_REGISTRATION";
export const FLOW_DEMO = "QR_DEMO";

export const QUICK_REPLY_FLOWS: readonly QuickReplyFlow[] = [
  { flow: FLOW_REGISTRATION, label: "Register to Confirm", payload: "REGISTER_TO_CONFIRM", replyTemplateName: "registration_confirmation", selection: "Registration Interested", what: "registration confirmation" },
  { flow: FLOW_DEMO, label: "Book a Free Demo", payload: "BOOK_FREE_DEMO", replyTemplateName: "free_demo_confirmation", selection: "Demo Requested", what: "free demo confirmation" },
];

const normalise = (s: string | null | undefined) => (s ?? "").replace(/[’‘`]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();

export function quickReplyFlowByName(flow: string): QuickReplyFlow | undefined {
  return QUICK_REPLY_FLOWS.find((f) => f.flow === flow);
}

/** Which button of the digital growth offer was tapped, from the real webhook payload. By its payload; or, when Meta returned the label instead (a template sent without payloads), by the exact label - but only on a reply to our own offer template. At most ONE flow ever matches, so one tap can never start two sends. */
export function matchQuickReplyFlow(interactive: InboundInteractive | null | undefined, repliedToTemplateName?: string | null): QuickReplyFlow | null {
  if (!interactive) return null;
  const byPayload = QUICK_REPLY_FLOWS.filter((f) => interactive.payload === f.payload);
  if (byPayload.length === 1) return byPayload[0]!;
  if (repliedToTemplateName !== DIGITAL_GROWTH_TEMPLATE_NAME) return null;
  const byLabel = QUICK_REPLY_FLOWS.filter((f) => normalise(interactive.text) === normalise(f.label) && (!interactive.payload || normalise(interactive.payload) === normalise(f.label)));
  return byLabel.length === 1 ? byLabel[0]! : null;
}

/** The payload to send with a quick-reply button of the offer template when its stored definition carries none. */
export function offerButtonPayload(templateName: string | undefined, buttonText: string | undefined): string | null {
  if (templateName !== DIGITAL_GROWTH_TEMPLATE_NAME) return null;
  return QUICK_REPLY_FLOWS.find((f) => normalise(f.label) === normalise(buttonText))?.payload ?? null;
}

export interface DemoDetails {
  name: string | null;
  contact: string;
}

/** Reads the customer's name and contact number out of a free-text reply ("Ravi Kumar 9876543210", "Name: Ravi, Mobile: +91 98765 43210"). Needs a valid Indian mobile number; returns null otherwise (a plain "ok" or "thanks" is not details). */
export function parseDemoDetails(input: string | null | undefined): DemoDetails | null {
  if (!input) return null;
  // The confirmation asks for "1 Your Name / 2 Contact Number", so answers often come as a numbered list ("1. Ravi", "2) 98765 43210", "1️⃣ Ravi"): the list numbers are not part of the details.
  const text = input.replace(/\d\u{FE0F}?\u{20E3}/gu, "").replace(/^[ \t]*\d{1,2}\s*[.):-]\s+/gm, "");
  const candidates = text.match(/\+?\d[\d\s().-]{8,}\d/g) ?? [];
  for (const raw of candidates) {
    let digits = raw.replace(/\D/g, "");
    if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    if (!/^[6-9]\d{9}$/.test(digits)) continue;
    const name = text
      .replace(raw, " ")
      .replace(/\b(my\s+name\s+is|name|full\s+name|contact(\s+(no|number))?|mobile(\s+(no|number))?|phone(\s+(no|number))?|whatsapp(\s+(no|number))?|number|no)\b\s*[:\-=]?/gi, " ")
      .replace(/[^\p{L}\p{M}\s.'-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100);
    return { name: /\p{L}{2}/u.test(name) ? name : null, contact: digits };
  }
  return null;
}
