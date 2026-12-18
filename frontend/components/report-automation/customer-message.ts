// Pure helpers of the Customer Message section (no React): schedule parsing, status wording and the per-message counts.
import type { CustomerMessageStatus, CustomerRecipientRow, CustomerTemplate } from "@/lib/api-client/endpoints/customer-message.api";
// relative, so the helper tests run without the app path alias
import { MAX_PARAMETER_NAME_LENGTH } from "../../lib/whatsapp-template-placement";

/** Dates and times are entered in India time (IST, UTC+5:30), the reporting timezone of the CRM; the server stores the exact instant. */
export const SCHEDULE_TIMEZONE_LABEL = "IST (India time)";

/** "2026-12-01" + "09:30" in IST -> the ISO instant, or null when either part is missing / invalid. */
export function scheduleToIso(date: string, time: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const at = new Date(`${date}T${time}:00+05:30`);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** The problem with a chosen schedule (null = fine). The server enforces the same limits. */
export function scheduleProblem(date: string, time: string, now: Date): string | null {
  const iso = scheduleToIso(date, time);
  if (!iso) return "Choose a date and a time.";
  const at = new Date(iso).getTime();
  if (at < now.getTime() + 60_000) return "Choose a time at least a minute from now, or use Send Now.";
  if (at > now.getTime() + 60 * 24 * 60 * 60_000) return "A message can be scheduled at most 60 days ahead.";
  return null;
}

export const STATUS_LABEL: Record<CustomerMessageStatus, string> = {
  SCHEDULED: "Scheduled",
  QUEUED: "Queued",
  SENDING: "Sending",
  SENT: "Sent",
  DELIVERED: "Delivered",
  READ: "Read",
  FAILED: "Failed",
  UNCERTAIN: "Uncertain",
  CANCELLED: "Cancelled",
};

export const STATUS_HELP: Partial<Record<CustomerMessageStatus, string>> = {
  SENT: "Accepted by WhatsApp. Delivery is confirmed only when Meta reports it.",
  UNCERTAIN: "WhatsApp did not answer, so it may have been delivered. It was not sent again.",
};

export const STATUS_TONE: Record<CustomerMessageStatus, string> = {
  SCHEDULED: "bg-slate-500/10 text-slate-700 dark:text-slate-300",
  QUEUED: "bg-slate-500/10 text-slate-700 dark:text-slate-300",
  SENDING: "bg-blue-500/10 text-blue-700 dark:text-blue-300",
  SENT: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
  DELIVERED: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  READ: "bg-emerald-600/15 text-emerald-800 dark:text-emerald-200",
  FAILED: "bg-red-500/10 text-red-700 dark:text-red-300",
  UNCERTAIN: "bg-amber-500/15 text-amber-800 dark:text-amber-200",
  CANCELLED: "bg-muted text-muted-foreground",
};

/** Counts for the summary chips, in the order they are shown. */
export function summarize(recipients: Pick<CustomerRecipientRow, "status">[]): { status: CustomerMessageStatus; count: number }[] {
  const order: CustomerMessageStatus[] = ["SCHEDULED", "QUEUED", "SENDING", "SENT", "DELIVERED", "READ", "FAILED", "UNCERTAIN", "CANCELLED"];
  return order.map((status) => ({ status, count: recipients.filter((r) => r.status === status).length })).filter((x) => x.count > 0);
}

/** Every typed value, in the template's field order, with the problem of the first empty one (the server re-checks all of it). */
export function missingFieldLabel(fields: { name: string; label: string }[], values: Record<string, string>): string | null {
  const gap = fields.find((f) => !(values[f.name] ?? "").trim());
  return gap ? gap.label : null;
}

/** The finished message for the on-screen preview while typing (the server's preview is the authority before sending). */
export function renderLocal(body: string, values: Record<string, string>): string {
  return body.replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (m, name: string) => ((values[name] ?? "").trim() ? values[name]!.trim() : m));
}

// ------------------------------------------------------------------------------------------------ recipients

/** One selected recipient: a CRM contact ("lead"), a person from the sender's own daily report list ("report"), or one of the sender's own private saved contacts ("contact"). */
export interface SelectedRecipient { key: string; id: string; name: string; phone: string; kind: "lead" | "report" | "contact" }

export const asRecipient = (kind: "lead" | "report" | "contact", c: { id: string; name: string; phone: string }): SelectedRecipient => ({ key: `${kind}:${c.id}`, id: c.id, name: c.name, phone: c.phone, kind });

/** Ticking / unticking. One entry per phone number: the same person reached through both lists is selected once (and gets one message). */
export function toggleRecipient(selected: SelectedRecipient[], next: SelectedRecipient): SelectedRecipient[] {
  return selected.some((s) => s.phone === next.phone) ? selected.filter((s) => s.phone !== next.phone) : [...selected, next];
}

export const recipientIds = (selected: SelectedRecipient[]) => {
  const contactIds = selected.filter((s) => s.kind === "contact").map((s) => s.id);
  return { leadIds: selected.filter((s) => s.kind === "lead").map((s) => s.id), reportRecipientIds: selected.filter((s) => s.kind === "report").map((s) => s.id), ...(contactIds.length > 0 ? { contactIds } : {}) };
};

/** The instant check shown while typing in Add Contact; the server applies the full rules and the duplicate check. */
export function contactFormProblem(name: string, phone: string): string | null {
  if (!name.trim()) return "Enter the contact's name.";
  if (!phone.trim()) return "Enter a WhatsApp number.";
  if (!/^\+?[\d\s\-().]+$/.test(phone.trim())) return "A WhatsApp number can contain only digits, spaces, dashes, brackets and a leading +.";
  const digits = phone.replace(/\D/g, "");
  return digits.length < 10 || digits.length > 15 ? "Enter the full number, e.g. +919876543210." : null;
}

// ------------------------------------------------------------------------------------------------ the template selector

export interface InvalidVariable { name: string; length: number }

export const invalidVariables = (t: Pick<CustomerTemplate, "fields">): InvalidVariable[] => t.fields.filter((f) => f.name.length > MAX_PARAMETER_NAME_LENGTH).map((f) => ({ name: f.name, length: f.name.length }));

/**
 * Splits the approved templates the server sent into the ones that can be chosen and the ones that cannot. A template is blocked when the server says so (sendProblem) OR a variable name is over Meta's
 * limit - either one is enough, so this screen can never offer a template the server would refuse. Nothing is renamed or changed.
 */
export function partitionTemplates<T extends Pick<CustomerTemplate, "fields" | "sendProblem">>(templates: T[]): { available: T[]; blocked: T[] } {
  const available: T[] = [];
  const blocked: T[] = [];
  for (const t of templates) (t.sendProblem || invalidVariables(t).length > 0 ? blocked : available).push(t);
  return { available, blocked };
}

/** Case-insensitive search by name, language or category; every typed word must match. */
export function searchTemplates<T extends Pick<CustomerTemplate, "name" | "language" | "category">>(templates: T[], term: string): T[] {
  const words = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return words.length === 0 ? templates : templates.filter((t) => words.every((w) => `${t.name} ${t.language} ${t.category ?? ""}`.toLowerCase().includes(w)));
}

// ------------------------------------------------------------------------------------------------ message templates and values

export const TEMPLATE_STATUSES = ["APPROVED", "PENDING", "DRAFT", "REJECTED", "DISABLED"] as const;

/** How many templates have each status (every status is listed, also with 0). */
export function statusCounts<T extends { status: string }>(templates: T[]): { status: string; count: number }[] {
  const extra = [...new Set(templates.map((t) => t.status))].filter((s) => !(TEMPLATE_STATUSES as readonly string[]).includes(s));
  return [...TEMPLATE_STATUSES, ...extra].map((status) => ({ status, count: templates.filter((t) => t.status === status).length }));
}

/** The typed values of exactly the template's own fields, in its order: a value left over from an earlier version of the template is never sent. */
export function valuesForFields(fields: { name: string }[], values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(fields.map((f) => [f.name, values[f.name] ?? ""]));
}

// ------------------------------------------------------------------------------------------------ what a failed send means

export interface SendFailure { kind: "template-changed" | "request-changed" | "unconfirmed"; title: string; message: string }

/**
 * What the user must be told after "send" failed. null = the server clearly refused it and nothing is outstanding (the ordinary error message is enough).
 * "unconfirmed": there is no proof either way - the request may have arrived, so the page must never suggest it did not.
 */
export function sendFailure(error: unknown): SendFailure | null {
  const response = (error as { response?: { status?: number; data?: { message?: unknown; data?: { code?: unknown } | null } } } | null)?.response;
  const code = response?.data?.data?.code;
  const said = typeof response?.data?.message === "string" ? response.data.message : "";
  if (code === "TEMPLATE_CHANGED") return { kind: "template-changed", title: "Not sent - preview the message again", message: said };
  if (code === "REQUEST_CHANGED") return { kind: "request-changed", title: "Your changes were NOT sent", message: said };
  if (!response || (response.status ?? 0) >= 500) {
    return { kind: "unconfirmed", title: "It is not known whether the last send went through", message: "Check Delivery status below before doing anything else. Sending the same message again without changes is safe from this screen (it cannot go out twice). If you change it, or reload or leave this screen, check Delivery status first." };
  }
  return null;
}
