export interface CreateLeadBody {
  firstName: string;
  lastName?: string;
  mobile?: string;
  email?: string;
  requirement?: string;
  location?: string;
  sourceId?: string;
  interestedProductId?: string;
  priority?: "LOW" | "MEDIUM" | "HIGH";
}

export interface UpdateLeadBody {
  firstName?: string;
  lastName?: string;
  mobile?: string;
  email?: string;
  requirement?: string;
  location?: string;
  sourceId?: string;
  interestedProductId?: string;
  workingStatus?: "NEW" | "ASSIGNED" | "RINGING" | "BUSY" | "CALL_BACK" | "FOLLOW_UP" | "SWITCHED_OFF" | "DND" | "NOT_REACHABLE" | "INTERESTED" | "NOT_INTERESTED" | "CONVERTED" | "CATALOG_SENT";
  priority?: "LOW" | "MEDIUM" | "HIGH";
  // Required when workingStatus changes to CALL_BACK or FOLLOW_UP: when to remind the salesperson.
  followUpAt?: string;
  // What the customer said, attached to the call back / follow up reminder.
  note?: string;
}

export type AssignmentFilter = "UNASSIGNED" | "ASSIGNED_TO_MANAGER" | "ASSIGNED_TO_SALESPERSON";

export type CustomerClassFilter = "REPEAT" | "LOYAL" | "VIP";

export interface ListLeadsQuery {
  page: number;
  limit: number;
  sourceId?: string;
  // Campaign segment (membership) and customer classification (order history): independent filters.
  segmentId?: string;
  customerClass?: CustomerClassFilter;
  workingStatus?: string;
  // Column filters of the Leads table (all combine with each other and with everything above).
  /** Lead column: every word must appear in the first or last name. */
  name?: string;
  /** Contact column: part of the phone number or the e-mail. */
  contact?: string;
  priority?: "LOW" | "MEDIUM" | "HIGH";
  /** Created column: inclusive IST calendar days, YYYY-MM-DD. */
  createdFrom?: string;
  createdTo?: string;
  lifecycleStage?: "LEAD" | "CUSTOMER";
  assignment?: AssignmentFilter;
  managerId?: string;
  salespersonId?: string;
  bucket?: "TODAY";
  search?: string;
  // ONLY: leads the AI calling agency made a payment-link request about. EXCLUDE: leads it did not.
  aiAgent?: "ONLY" | "EXCLUDE";
  // Leads with an AI Agent request of this intent (implies AI Agent leads).
  aiAgentIntent?: "ALREADY_ORDERED" | "INTERESTED";
}

/** The list's filters, without paging. */
export type LeadFilters = Omit<ListLeadsQuery, "page" | "limit">;

export type ExportLeadsQuery = LeadFilters & { format: "xlsx" | "csv" };

/** The filters a "select every lead in this segment" bulk action may carry instead of explicit ids. */
export type LeadIdFilter = Partial<Pick<ListLeadsQuery, "segmentId" | "customerClass" | "assignment" | "sourceId" | "workingStatus" | "search" | "managerId" | "salespersonId" | "name" | "contact" | "priority" | "createdFrom" | "createdTo">>;

export interface BulkAssignManagerBody {
  leadIds: string[];
  filter?: LeadIdFilter;
  method: "MANUAL" | "ROUND_ROBIN";
  managerId?: string;
  managerIds?: string[];
}

export interface BulkAssignSalespersonBody {
  leadIds: string[];
  filter?: LeadIdFilter;
  method: "MANUAL" | "ROUND_ROBIN";
  salespersonId?: string;
  salespersonIds?: string[];
}

export interface BulkUpdateStatusBody {
  leadIds: string[];
  workingStatus: "NEW" | "ASSIGNED" | "RINGING" | "BUSY" | "CALL_BACK" | "FOLLOW_UP" | "SWITCHED_OFF" | "DND" | "NOT_REACHABLE" | "INTERESTED" | "NOT_INTERESTED" | "CONVERTED" | "CATALOG_SENT";
  // Required when workingStatus is CALL_BACK or FOLLOW_UP: when to remind whoever owns each lead.
  followUpAt?: string;
}

export interface ImportPreviewBody {
  columnMapping: Record<string, string>;
}

/** One pool of leads for "Assign telecallers": ticked leads OR everything a filter matches, with its own telecallers and mode. */
export interface AssignPlanGroupBody {
  label?: string;
  leadIds?: string[];
  filter?: LeadIdFilter;
  /** The size the user previewed; a different size now means the leads changed and nothing is saved. */
  expectedTotal?: number;
  mode: "ROUND_ROBIN" | "MANUAL";
  salespersonIds: string[];
  counts?: { salespersonId: string; count: number }[];
}
