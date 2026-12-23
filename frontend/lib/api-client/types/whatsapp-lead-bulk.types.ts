import type { ConversationSummary, Pagination } from "./whatsapp-history.types";
import type { LeadListParams } from "./lead.types";

// Bulk WhatsApp template send from All Leads (Admin / Manager) and the Lead Distributors tab. Mirrors backend whatsapp.lead-bulk.types.ts.

/** The complete All Leads filter, exactly as the list applies it (AI Agent filters included). */
export type LeadBulkFilter = Omit<LeadListParams, "page" | "limit">;

export type LeadBulkRecipientClass = "READY" | "MISSING_VARIABLE" | "INVALID_PHONE" | "OPTED_OUT" | "CUSTOMER_DEACTIVATED" | "DUPLICATE_PHONE" | "RECENTLY_SENT" | "MARKETING_LIMITED";

export interface LeadBulkSelection {
  leadIds?: string[];
  filter?: LeadBulkFilter;
  /** How many leads the page shows as selected; a different count on the server means the list changed and nothing is sent. */
  expectedTotal?: number;
}

export interface LeadBulkPreviewInput extends LeadBulkSelection {
  templateId: string;
  manualValues?: Record<string, string>;
  fallbackValues?: Record<string, string>;
}

export interface LeadBulkCreateInput extends LeadBulkPreviewInput {
  idempotencyKey: string;
}

export interface LeadBulkPreview {
  template: { id: string; name: string; language: string; category: string | null; body: string; variables: string[] };
  totalMatched: number;
  requiredManual: string[];
  summary: Record<LeadBulkRecipientClass, number>;
  affected: { leadId: string; name: string; mobile: string | null; status: LeadBulkRecipientClass; reason: string }[];
  affectedTruncated: boolean;
  samples: { leadId: string; name: string; body: string }[];
}

export type LeadBulkJobStatus = "RUNNING" | "COMPLETED" | "CANCELLED" | "FAILED";

export interface LeadBulkProgress {
  id: string;
  name: string;
  status: LeadBulkJobStatus | string;
  template: { id: string; name: string };
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  completedAt: string | null;
  failureReason: string | null;
  pausedUntil: string | null;
  counts: { total: number; pending: number; submitted: number; delivered: number; read: number; failed: number; skipped: number; /** Of the failed: Meta refused with error 131049 ("Not delivered – Meta marketing limit"). */ marketingLimited?: number };
  reasons: { reason: string; count: number }[];
}

export type LeadBulkDisplayStatus = "PENDING" | "SUBMITTED" | "DELIVERED" | "READ" | "FAILED" | "SKIPPED";

export interface LeadBulkRecipientRow {
  leadId: string;
  name: string;
  mobile: string | null;
  status: LeadBulkDisplayStatus;
  reason: string | null;
  errorCode?: string | null;
  /** "Not delivered – Meta marketing limit" when Meta refused the message with error 131049. */
  notDeliveredLabel?: string | null;
  messageStatus: string | null;
  at: string | null;
}

export interface LeadBulkRecipientList {
  items: LeadBulkRecipientRow[];
  pagination: Pagination;
}

/** A Lead Distributors row: the normal conversation summary plus who owns the lead and its campaign segment(s). */
export interface DistributorConversationSummary extends ConversationSummary {
  distributorSince: string;
  assignedManager: { id: string; name: string } | null;
  salesperson: { id: string; name: string } | null;
  segments: string[];
}

export interface DistributorConversationList {
  items: DistributorConversationSummary[];
  pagination: Pagination;
}

export interface ListDistributorParams {
  page: number;
  pageSize: number;
  search?: string;
}
