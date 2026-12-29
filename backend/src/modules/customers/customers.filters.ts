import { LifecycleStage, type LeadWorkingStatus, type PaymentMethod, type PaymentStatus, type ShipmentStatus } from "../../../generated/prisma/enums.js";
import { aiAgentWhere, type AiAgentTag } from "../agency/agency.tag.js";
import { isAiAdoption } from "../workspace/workspace.context.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { computePaymentBreakdown, derivePaymentMode, derivePaymentStatus, fullName } from "../orders/orders.filters.js";
import type { ShipmentDetail } from "../orders/orders.types.js";
import { fromCents, sumCents, toCents } from "../shopify/shopify.money.js";
import { deriveNextBestAction, type NbaOrderInput } from "./nba.js";
import { deriveCustomerSegment } from "./segment.js";
import type {
  CustomerListItem,
  CustomerOrderSummary,
  CustomerPaymentSummary,
  CustomerProfile,
  CustomerSegmentInfo,
  ListCustomersQuery,
  NextBestActionInfo,
} from "./customers.types.js";

// One lead (customer), but only if the user's lead scope allows it. Mirrors orders.filters.ts'
// scopedOrderWhere so a customer id that exists but is out of scope looks the same as a missing one.
export function scopedLeadWhere(leadId: string, leadScope: Prisma.LeadWhereInput): Prisma.LeadWhereInput {
  return Object.keys(leadScope).length > 0 ? { AND: [{ id: leadId }, leadScope] } : { id: leadId };
}

export interface LeadProfileInput {
  id: string;
  leadNumber: string;
  firstName: string;
  lastName: string | null;
  mobile: string | null;
  email: string | null;
  workingStatus: CustomerProfile["workingStatus"];
  priority: CustomerProfile["priority"];
  createdAt: Date;
  lastActivityAt: Date | null;
  lastContactedAt: Date | null;
  source: { id: string; name: string } | null;
  owner: { id: string; name: string } | null;
}

export function mapProfile(lead: LeadProfileInput): CustomerProfile {
  return {
    leadId: lead.id,
    leadNumber: lead.leadNumber,
    name: fullName(lead.firstName, lead.lastName),
    mobile: lead.mobile,
    email: lead.email,
    source: lead.source,
    owner: lead.owner,
    workingStatus: lead.workingStatus,
    priority: lead.priority,
    createdAt: lead.createdAt,
    lastActivityAt: lead.lastActivityAt,
    lastContactedAt: lead.lastContactedAt,
  };
}

export interface ShipmentSummaryInput {
  id: string;
  status: ShipmentStatus;
  courier: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  shippedAt: Date | null;
  expectedDeliveryAt: Date | null;
  deliveredAt: Date | null;
  returnedAt: Date | null;
  createdAt: Date;
}

export interface OrderSummaryInput {
  id: string;
  orderNumber: string;
  externalNumber: string | null;
  source: CustomerOrderSummary["source"];
  createdAt: Date;
  currency: string;
  totalAmount: { toString(): string };
  status: CustomerOrderSummary["status"];
  payments: { status: PaymentStatus; method: PaymentMethod | null; amount: { toString(): string }; refundedAmount: { toString(): string } | null }[];
  // Expected pre-sorted most-recent-first (same convention as the order list itself).
  shipments: ShipmentSummaryInput[];
}

export function mapOrderSummary(order: OrderSummaryInput): CustomerOrderSummary {
  const latest = order.shipments[0];
  const latestShipment: ShipmentDetail | null = latest
    ? {
        id: latest.id,
        status: latest.status,
        courier: latest.courier,
        trackingNumber: latest.trackingNumber,
        trackingUrl: latest.trackingUrl,
        shippedAt: latest.shippedAt,
        expectedDeliveryAt: latest.expectedDeliveryAt,
        deliveredAt: latest.deliveredAt,
        returnedAt: latest.returnedAt,
        createdAt: latest.createdAt,
      }
    : null;

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    externalNumber: order.externalNumber,
    source: order.source,
    createdAt: order.createdAt,
    currency: order.currency,
    totalAmount: order.totalAmount.toString(),
    status: order.status,
    paymentStatus: derivePaymentStatus(order.payments),
    paymentMode: derivePaymentMode(order.payments),
    latestShipment,
  };
}

// All money is summed in integer cents (via computePaymentBreakdown, the same per-order math the
// reconciliation module uses) so totals across many orders/payments never drift, and a customer's
// payment summary can never disagree with the reconciliation view about the same orders.
export function buildPaymentSummary(orders: OrderSummaryInput[]): CustomerPaymentSummary {
  let paidCents = 0;
  let pendingCents = 0;
  let failedCents = 0;
  let refundedCents = 0;
  let outstandingCents = 0;
  let successfulPaymentCount = 0;
  let pendingPaymentCount = 0;
  let failedPaymentCount = 0;
  let refundedPaymentCount = 0;
  let codOrderCount = 0;
  let codCents = 0;
  let prepaidOrderCount = 0;
  let prepaidCents = 0;

  for (const order of orders) {
    const mode = derivePaymentMode(order.payments);
    const orderTotalCents = toCents(order.totalAmount.toString());
    if (mode === "COD") {
      codOrderCount++;
      codCents += orderTotalCents;
    } else if (mode === "PREPAID") {
      prepaidOrderCount++;
      prepaidCents += orderTotalCents;
    }

    const breakdown = computePaymentBreakdown(order.payments);
    paidCents += breakdown.paidCents;
    pendingCents += breakdown.pendingCents;
    failedCents += breakdown.failedCents;
    refundedCents += breakdown.refundedCents;
    outstandingCents += Math.max(orderTotalCents - breakdown.paidCents - breakdown.refundedCents, 0);
    successfulPaymentCount += breakdown.successfulPaymentCount;
    pendingPaymentCount += breakdown.pendingPaymentCount;
    failedPaymentCount += breakdown.failedPaymentCount;
    refundedPaymentCount += breakdown.refundedPaymentCount;
  }

  return {
    orderCount: orders.length,
    totalOrderValue: fromCents(sumCents(orders.map((o) => o.totalAmount.toString()))),
    totalPaid: fromCents(paidCents),
    totalPending: fromCents(pendingCents),
    totalFailed: fromCents(failedCents),
    totalRefunded: fromCents(refundedCents),
    totalOutstanding: fromCents(outstandingCents),
    successfulPaymentCount,
    pendingPaymentCount,
    failedPaymentCount,
    refundedPaymentCount,
    codOrderCount,
    codValue: fromCents(codCents),
    prepaidOrderCount,
    prepaidValue: fromCents(prepaidCents),
  };
}

// ---- E6.7: Customer Segments & Post-Sale Management ----

// The customer's lifecycle segment, built from the exact same orders/paymentSummary the rest of
// Customer 360 already computed - never a second, independent calculation of "paid" or "orders".
export function buildSegmentInfo(
  lead: { workingStatus: LeadWorkingStatus },
  hasActiveInterestedPeriod: boolean,
  orders: OrderSummaryInput[],
  paymentSummary: CustomerPaymentSummary,
  now?: Date,
): CustomerSegmentInfo {
  return deriveCustomerSegment({
    workingStatus: lead.workingStatus,
    hasActiveInterestedPeriod,
    orders: orders.map((o) => ({ createdAt: o.createdAt, payments: o.payments })),
    totalPaidCents: toCents(paymentSummary.totalPaid),
    now,
  });
}

/** A search box made only of digits and phone punctuation ("98765 43210", "+91-98765-43210", "(987) 654") is a phone number. */
const PHONE_LIKE = /^[\d\s+\-().]+$/;

/** The digit strings a phone search can match: what was typed, and the national number without a +91 / 91 / 0 prefix. */
export function phoneSearchVariants(search: string): string[] {
  if (!PHONE_LIKE.test(search)) return [];
  const digits = search.replace(/\D/g, "");
  if (digits.length < 3) return [];
  const variants = new Set([digits]);
  const national = digits.length >= 12 && digits.startsWith("91") ? digits.slice(2) : digits.length === 11 && digits.startsWith("0") ? digits.slice(1) : digits;
  variants.add(national);
  return [...variants];
}

/**
 * The customer search box, on the server (so it covers the whole authorised result set, not one page). Case-insensitive "contains":
 *  - a phone number matches however it was typed (spaces, dashes, +91, 91, leading 0) against both the stored number and its canonical +<country><number> form, and a partial number matches too;
 *  - a name is split into words and EVERY word must match the first name, last name, lead number, e-mail or number, so "Asha Kumar" finds first name Asha + last name Kumar (a single contains over one field never could).
 * It only narrows the authorised set - the caller's lead scope is applied separately and is never widened by it.
 */
export function customerSearchWhere(search: string): Prisma.LeadWhereInput {
  const text = search.trim().replace(/\s+/g, " ");
  const contains = (value: string) => ({ contains: value, mode: "insensitive" as const });
  const phones = phoneSearchVariants(text);
  const phoneClauses: Prisma.LeadWhereInput[] = phones.flatMap((p) => [{ mobile: contains(p) }, { normalizedMobile: contains(p) }]);
  const wordClauses = (word: string): Prisma.LeadWhereInput => ({ OR: [{ firstName: contains(word) }, { lastName: contains(word) }, { leadNumber: contains(word) }, { mobile: contains(word) }, { email: contains(word) }] });
  const words = text.split(" ").filter(Boolean);
  return { OR: [...phoneClauses, { AND: words.map(wordClauses) }] };
}

export function buildCustomerListWhere(query: Pick<ListCustomersQuery, "ownerId" | "dateFrom" | "dateTo" | "search" | "aiAgent" | "aiAgentIntent">, leadScope: Prisma.LeadWhereInput): Prisma.LeadWhereInput {
  const and: Prisma.LeadWhereInput[] = [];

  // Customers page: only leads that actually converted - lifecycleStage flips to CUSTOMER the
  // moment an order is placed/synced (orders.service.ts), never set any other way. A lead still
  // being worked, with no order yet, never shows up here as a "customer".
  // AI Adoption has no orders, so there every lead counts: campaigns and the Inbox's New Chat find people through this list.
  if (!isAiAdoption()) and.push({ lifecycleStage: LifecycleStage.CUSTOMER });
  // A deactivated customer (Part 8, WhatsApp Inbox: "Delete Customer") is never removed from the
  // database, but it must stop appearing in every operational funnel that reads this same list -
  // the customer list itself, campaign/bulk-send audience resolution (resolveMatchingCustomers below
  // is what both of those call), and (via a direct workingStatus check) the WhatsApp Inbox and
  // dashboard counts. Their record/history stays fully reachable via a direct Customer 360 lookup,
  // which does not go through this filter - only list/audience views do.
  and.push({ workingStatus: { not: "DEACTIVATED" } });
  if (Object.keys(leadScope).length > 0) and.push(leadScope);
  if (query.ownerId) and.push({ ownerId: query.ownerId });
  if (query.dateFrom || query.dateTo) and.push({ createdAt: { gte: query.dateFrom, lte: query.dateTo } });
  if (query.search?.trim()) and.push(customerSearchWhere(query.search));
  and.push(...aiAgentWhere(query.aiAgent, query.aiAgentIntent));

  return and.length > 0 ? { AND: and } : {};
}

// ---- E6.8: Next Best Action ----

// Built from the exact same orders/segment/paymentSummary already computed - the recommendation can
// never disagree with the segment or payment summary shown alongside it.
export function buildNbaInfo(orders: OrderSummaryInput[], segmentInfo: CustomerSegmentInfo, paymentSummary: CustomerPaymentSummary): NextBestActionInfo {
  const nbaOrders: NbaOrderInput[] = orders.map((o) => ({
    id: o.id,
    orderNumber: o.orderNumber,
    totalAmount: o.totalAmount,
    payments: o.payments,
    latestShipmentStatus: o.shipments[0]?.status ?? null,
  }));

  return deriveNextBestAction({
    segment: segmentInfo,
    orders: nbaOrders,
    totalPaidCents: toCents(paymentSummary.totalPaid),
    totalOutstandingCents: toCents(paymentSummary.totalOutstanding),
  });
}

export interface CustomerListLeadInput {
  id: string;
  leadNumber: string;
  firstName: string;
  lastName: string | null;
  mobile: string | null;
  workingStatus: LeadWorkingStatus;
  owner: { id: string; name: string } | null;
  hasActiveInterestedPeriod: boolean;
  aiAgent?: AiAgentTag | null;
}

// `orders` must already be sorted most-recent-first (the same convention as everywhere else in this
// module), so `orders[0]` is the customer's current/latest order.
export function mapCustomerListItem(lead: CustomerListLeadInput, orders: OrderSummaryInput[], now?: Date): CustomerListItem {
  const paymentSummary = buildPaymentSummary(orders);
  const segmentInfo = buildSegmentInfo(lead, lead.hasActiveInterestedPeriod, orders, paymentSummary, now);
  const nba = buildNbaInfo(orders, segmentInfo, paymentSummary);
  const latest = orders[0];
  const latestSummary = latest ? mapOrderSummary(latest) : null;

  return {
    leadId: lead.id,
    leadNumber: lead.leadNumber,
    name: fullName(lead.firstName, lead.lastName),
    mobile: lead.mobile,
    segment: segmentInfo.segment,
    segmentReason: segmentInfo.reason,
    orderCount: orders.length,
    totalPaid: paymentSummary.totalPaid,
    outstandingAmount: paymentSummary.totalOutstanding,
    lastOrderAt: latest?.createdAt ?? null,
    currentOrderStatus: latest?.status ?? null,
    currentPaymentStatus: latestSummary?.paymentStatus ?? null,
    currentShipmentStatus: latestSummary?.latestShipment?.status ?? null,
    owner: lead.owner,
    nbaAction: nba.action,
    nbaPriority: nba.priority,
    nbaReason: nba.reason,
    aiAgent: lead.aiAgent ?? null,
  };
}
