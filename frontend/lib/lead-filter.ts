import type { LeadIdFilter, LeadListParams } from "@/lib/api-client/types/lead.types";

const KEYS = ["segmentId", "customerClass", "assignment", "sourceId", "workingStatus", "search", "managerId", "salespersonId", "name", "contact", "priority", "createdFrom", "createdTo"] as const;

/** The full set of filters the All Leads list applies - AI Agent filters, "today" bucket and all. A bulk MESSAGE must use this, not idFilterOf: the id filter used for assigning leaves some of these out, which would message leads the page does not show. */
const FULL_KEYS = [...KEYS, "bucket", "aiAgent", "aiAgentIntent"] as const;
/** With no active filter: null, or {} = every lead when `everyLead` is allowed (AI Adoption only; the server checks). */
export function bulkMessageFilterOf(filters: Omit<LeadListParams, "page" | "limit">, everyLead = false): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const k of FULL_KEYS) {
    const v = (filters as Record<string, unknown>)[k];
    if (typeof v === "string" && v !== "") out[k] = v;
  }
  return Object.keys(out).length > 0 || everyLead ? out : null;
}

/** True when any filter that narrows the list is set (the column filters included). */
export function hasActiveFilters(filters: Omit<LeadListParams, "page" | "limit">): boolean {
  return KEYS.some((k) => typeof filters[k] === "string" && filters[k] !== "") || Boolean(filters.bucket || filters.aiAgent || filters.aiAgentIntent);
}

/**
 * The part of the lead list's filters that "select every lead matching this filter" may send to the server instead of tens of thousands of ids.
 * null when no such filter is active: selecting "everything" with no filter is never offered.
 */
export function idFilterOf(filters: Omit<LeadListParams, "page" | "limit">): LeadIdFilter | null {
  const out: Record<string, string> = {};
  for (const k of KEYS) {
    const v = filters[k];
    if (typeof v === "string" && v !== "") out[k] = v;
  }
  return Object.keys(out).length > 0 ? (out as LeadIdFilter) : null;
}

/**
 * The sources offered by the Leads table's Source filter. Importing a file creates a source for every name in its Source column, so "WhatsApp" and "WHATSAP" sit beside the real inbound source (type WHATSAPP),
 * the only one the server matches WhatsApp leads on. Those look-alikes are left out whenever the real one exists.
 */
export function leadSourceOptions<T extends { name: string; type: string }>(sources: T[]): T[] {
  if (!sources.some((s) => s.type === "WHATSAPP")) return sources;
  return sources.filter((s) => s.type === "WHATSAPP" || !/whats\s*ap/i.test(s.name));
}

// Page-size options for the All Leads list (kept out of the page file: a Next.js page may only export its default component).
export const PAGE_SIZES = [20, 50, 100] as const;
