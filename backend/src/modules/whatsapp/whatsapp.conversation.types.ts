import type { ConversationMode, OrderConversationState, WhatsAppProviderName } from "../../../generated/prisma/enums.js";

// A single accumulated line item - deliberately one product per AI-driven draft, not a cart. Matches
// the phase 3 example conversation ("I want Immunity Booster" -> quantity -> confirm) and keeps the
// state machine/idempotency guard simple and reviewable. A human can still build a multi-item order
// manually via the existing create-order-dialog.tsx, which this draft only ever prefills.
export interface OrderDraft {
  productId?: string;
  productName?: string;
  variantId?: string;
  variantName?: string;
  unitPrice?: string;
  quantity?: number;
  customerName?: string;
  phone?: string;
  addressLine?: string;
  city?: string;
  state?: string;
  pincode?: string;
  paymentMethod?: "COD" | "CASH" | "CARD" | "UPI" | "NET_BANKING" | "WALLET" | "PAYMENT_LINK" | "OTHER";
}

export interface ConversationDetail {
  leadId: string;
  provider: WhatsAppProviderName;
  mode: ConversationMode;
  assignedTo: { id: string; name: string } | null;
  orderState: OrderConversationState;
  orderDraft: OrderDraft | null;
  aiSuggestedReply: string | null;
  lastAiHandoffReason: string | null;
  createdOrderId: string | null;
  unreadCount: number;
  archived: boolean;
  /** Who the conversation is with (name + phone), present on the read-only view so the Inbox header never depends on the team-scoped Customer 360 lookup. */
  contact?: { name: string; mobile: string | null; leadNumber: string };
  /** Present on the Inbox view: whether this user may create an order from this chat, and if not, why (actionable, safe to show). */
  canCreateOrder?: boolean;
  createOrderBlockedReason?: string | null;
  /** The lead the order is created under: the chat's own lead, or - when several leads share this phone - the one this user is entitled to. Never a new customer. */
  orderLead?: { id: string; name: string } | null;
  /** The automated follow-up this conversation's latest button tap started (e.g. the distributor information), with why it was not sent when it was blocked or failed. */
  followup?: { status: "PENDING" | "CLAIMED" | "SENT" | "BLOCKED" | "FAILED" | "SKIPPED"; reason: string | null; templateName: string; at: Date } | null;
}

export interface AssignConversationInput {
  userId: string;
}
