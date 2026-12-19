import type { AbandonmentStatus, AbandonmentType, CallDirection, CallStatus, LeadWorkingStatus, RecoveryActionStatus, RecoveryActionType } from "../../../generated/prisma/enums.js";
import type { CustomerContext } from "./abandonment.customer-context.js";
import type { Pagination } from "../orders/orders.types.js";
import type { AiAgentTag } from "../agency/agency.tag.js";

// Abandoned-checkout queue ("/dashboard/abandoned-leads"). Reads the Abandonment/RecoveryAction tables
// E6's Customer 360 timeline already renders (customers.timeline.ts) - this is the first module that
// writes and lists them directly, rather than only rendering them inside one lead's history.

/** UNASSIGNED = no manager yet; ASSIGNED_TO_MANAGER = a manager but no telecaller; ASSIGNED_TO_SALESPERSON = has a telecaller; UNASSIGNED_TELECALLER = no telecaller yet (with or without a manager) - the distribution backlog. */
export type AbandonmentAssignmentFilter = "UNASSIGNED" | "ASSIGNED_TO_MANAGER" | "ASSIGNED_TO_SALESPERSON" | "UNASSIGNED_TELECALLER";

/** Which day(s) of abandoned checkouts to list, by when the checkout was abandoned (Abandonment.detectedAt), in the reporting timezone (IST). Absent / "all" = no restriction. */
export type AbandonmentDateRange = "today" | "yesterday" | "all";

export interface ListAbandonmentsQuery {
  page: number;
  pageSize: number;
  search?: string;
  status?: AbandonmentStatus;
  type?: AbandonmentType;
  dateFrom?: Date;
  dateTo?: Date;
  dateRange?: AbandonmentDateRange;
  assignment?: AbandonmentAssignmentFilter;
  managerId?: string;
  salespersonId?: string;
  /** Filters on the underlying Lead's own pipeline status, same field the Leads page filters on. */
  workingStatus?: LeadWorkingStatus;
  /** Pending for calling: the lead is still New or Assigned (a first call has not been made). Used by the dashboards' all-time cards so the list matches the card's number. */
  pending?: "true";
  /** Item keys from GET /abandonments/items (see abandonment.items.ts). Several keys mean "any of these" (OR). */
  items?: string[];
  /** Column filters of the table: lead name / lead number, mobile / email, assigned telecaller or manager name (all "contains", case-insensitive). */
  lead?: string;
  contact?: string;
  assignee?: string;
  /** The type of the LATEST recovery action, or "NONE" for a lead nobody has acted on. */
  lastAction?: "CALL" | "CALLBACK" | "CONTINUE_ORDER" | "NONE";
  /** Today's daily bucket: leads put in the telecaller's bucket today that they have not worked yet. */
  bucket?: "TODAY";
  /** Cart value range (inclusive), in the cart's own currency. */
  valueMin?: number;
  valueMax?: number;
  /** The AI calling agency: ONLY / EXCLUDE leads it contacted the CRM about, and/or one intent (same meaning as on the Leads and Customers lists). */
  aiAgent?: "ONLY" | "EXCLUDE";
  aiAgentIntent?: "ALREADY_ORDERED" | "INTERESTED";
}

// Structured cart detail written by the ingesting processor (e.g. shiprocket.abandonment.processor.ts)
// onto Abandonment.cartSnapshot. Null on rows written before that column existed - the UI falls back
// to `summary` (the Activity-recorded text) for those.
export interface CartSnapshot {
  cartValue: string | null;
  currency: string | null;
  itemCount: number | null;
  itemNames: string[];
  /** Per-line product/variant id, SKU, name and quantity. Absent on carts captured before this was stored. */
  items: CartSnapshotItem[];
  stage: string | null;
  checkoutUrl: string | null;
}

export interface CartSnapshotItem {
  productId: string | null;
  variantId: string | null;
  sku: string | null;
  name: string;
  quantity: number | null;
}

// Same shape frontend's Call type (calling.types.ts) expects - lets the abandoned-leads queue and lead
// detail page reuse the exact same calling/history UI components normal leads already have.
export interface AbandonmentCallItem {
  id: string;
  provider: string;
  direction: CallDirection;
  status: CallStatus;
  startedAt: Date | null;
  answeredAt: Date | null;
  endedAt: Date | null;
  durationSeconds: number | null;
  recording: { recordingUrl: string | null } | null;
  agent: { id: string; name: string } | null;
  notes: string | null;
  outcome: { id: string; name: string; code: string } | null;
}

export interface CallAttemptBreakdown {
  successful: number;
  failed: number;
  ringing: number;
}

export interface AbandonmentListItem {
  id: string;
  type: AbandonmentType;
  status: AbandonmentStatus;
  detectedAt: Date;
  recoveredAt: Date | null;
  priorityScore: string | null;
  priorityReason: string | null;
  /** Legacy free-text fallback (from the Activity row) for abandonments recorded before cartSnapshot existed. */
  summary: string | null;
  cartSnapshot: CartSnapshot | null;
  lead: {
    id: string;
    leadNumber: string;
    firstName: string;
    lastName: string | null;
    name: string;
    mobile: string | null;
    email: string | null;
    /** The lead's own pipeline status (NEW/ASSIGNED/.../CONVERTED) - separate from this abandonment's
     *  cart-recovery status above. A salesperson never sees ASSIGNED here either, same as the Leads page. */
    workingStatus: LeadWorkingStatus;
    assignedManager: { id: string; name: string } | null;
    owner: { id: string; name: string } | null;
    calls: AbandonmentCallItem[];
    /** Outbound calls placed to this lead (one per Call row, whatever its outcome); inbound calls and page views are not attempts. */
    callAttempts: number;
    /** The outbound attempts split by what happened: answered / failed to connect / still ringing or in progress. successful + failed + ringing = callAttempts. Absent on the single-lead detail. */
    callBreakdown?: CallAttemptBreakdown;
    /** This lead's pending call back / follow up reminder, if any - same shape leadListInclude.tasks
     *  gives the Leads page, so the call-outcome form here can pre-fill/replace it identically. */
    tasks: { id: string; type: string; scheduledAt: Date | null }[];
    /** The "AI Agent" tag (intent / method / interested); null when the agency never contacted the CRM about this lead. */
    aiAgent: AiAgentTag | null;
  };
  source: { id: string; name: string } | null;
  latestRecoveryAction: { type: RecoveryActionType; status: RecoveryActionStatus; createdAt: Date } | null;
}

export interface AbandonmentSummary {
  total: number;
  active: number;
  inProgress: number;
  recovered: number;
  notRecovered: number;
  expired: number;
}

export interface AbandonmentListResult {
  items: AbandonmentListItem[];
  summary: AbandonmentSummary;
  pagination: Pagination;
}

export interface RecoveryActionItem {
  id: string;
  type: RecoveryActionType;
  status: RecoveryActionStatus;
  notes: string | null;
  createdAt: Date;
  completedAt: Date | null;
  performedBy: { id: string; name: string } | null;
}

export interface AbandonmentDetail extends AbandonmentListItem, CustomerContext {
  reference: { referenceType: string | null; referenceId: string | null };
  recoveryActions: RecoveryActionItem[];
}

export interface CreateRecoveryActionBody {
  type: RecoveryActionType;
  status?: RecoveryActionStatus;
  notes?: string;
}

export interface UpdateAbandonmentStatusBody {
  status: AbandonmentStatus;
}

export interface BulkAssignManagerBody {
  abandonmentIds: string[];
  method: "MANUAL" | "ROUND_ROBIN";
  managerId?: string;
  managerIds?: string[];
}

export interface BulkAssignSalespersonBody {
  abandonmentIds: string[];
  method: "MANUAL" | "ROUND_ROBIN";
  /** Legacy: every selected lead to this one telecaller. */
  salespersonId?: string;
  /** ROUND_ROBIN: the telecallers the selected leads are dealt across (in this order, starting with the first). */
  salespersonIds?: string[];
  /** MANUAL: the telecaller of each lead (several telecallers allowed); a lead without an entry is not assigned. */
  assignments?: { abandonmentId: string; salespersonId: string }[];
}

/** What a bulk salesperson assignment did. The employee-wise counts are present for the plan-based modes (Manual with several salespersons, Round Robin). */
export interface BulkAssignSalespersonResult {
  assignedCount: number;
  unchangedCount?: number;
  selectedCount?: number;
  perSalesperson?: { salespersonId: string; name: string; assignedCount: number; unchangedCount: number }[];
}

// Distinct from UpdateAbandonmentStatusBody above: this changes the underlying LEAD's pipeline
// status (workingStatus - NEW/INTERESTED/NOT_INTERESTED/...), not the Abandonment's own cart-recovery
// status (ACTIVE/RECOVERED/...). Same admin-only bulk tool the Leads page has, offered here too since
// an abandoned lead is still a Lead underneath.
export interface BulkUpdateLeadStatusBody {
  abandonmentIds: string[];
  workingStatus: "NEW" | "ASSIGNED" | "RINGING" | "BUSY" | "CALL_BACK" | "FOLLOW_UP" | "SWITCHED_OFF" | "DND" | "NOT_REACHABLE" | "INTERESTED" | "NOT_INTERESTED" | "CONVERTED" | "CATALOG_SENT";
  followUpAt?: string;
}

/** Assign telecallers to a selection of any size: the ticked ids OR the list filters (+ ids un-ticked since). Equal (ROUND_ROBIN) or manual counts. */
export interface AbandonmentAssignPlanBody {
  abandonmentIds?: string[];
  filters?: ListAbandonmentsQuery;
  excludeIds?: string[];
  mode: "ROUND_ROBIN" | "EQUAL" | "MANUAL";
  salespersonIds: string[];
  counts?: { salespersonId: string; count: number }[];
  expectedTotal?: number;
  apply: boolean;
}
