// Kept in sync with backend/src/modules/whatsapp/whatsapp.history.types.ts.
import type { WhatsAppProvider } from "./whatsapp-templates.types";

export type WhatsAppDirection = "INBOUND" | "OUTBOUND";
export type WhatsAppMessageStatus = "QUEUED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "RECEIVED";

export interface ListMessagesParams {
  page: number;
  pageSize: number;
  leadId?: string;
  direction?: WhatsAppDirection;
  status?: WhatsAppMessageStatus;
  provider?: WhatsAppProvider;
  templateId?: string;
  orderId?: string;
  // ISO date-times
  dateFrom?: string;
  dateTo?: string;
  search?: string;
}

export interface WhatsAppMessageHistoryItem {
  id: string;
  provider: WhatsAppProvider;
  direction: WhatsAppDirection;
  messageType: string;
  status: WhatsAppMessageStatus;
  providerMessageId: string | null;
  /** Real provider-reported reply reference (Meta's context.id) - which earlier message (by its own
   *  providerMessageId) the customer actually tapped "reply" on. Null for most inbound messages
   *  (no reply gesture used) and always null for outbound ones - never inferred client-side. */
  replyToProviderMessageId: string | null;
  /** A button the customer tapped (its label and payload); null for every other message. */
  interactive: { text: string | null; payload: string | null } | null;
  body: string | null;
  errorMessage: string | null;
  /** Meta's numeric error code (e.g. "131042"), when known - already folded into errorMessage's own
   *  text too, so the existing errorMessage rendering stays the single source shown to the user. */
  errorCode: string | null;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  receivedAt: string | null;
  customer: { leadId: string; leadNumber: string; name: string } | null;
  template: { id: string; name: string } | null;
  order: { id: string; orderNumber: string; externalNumber: string | null } | null;
  sentBy: { id: string; name: string } | null;
  /** Whether the CURRENT CRM user has starred this message - per-viewer, not a property of the
   *  message itself (see WhatsAppMessageUserState). */
  starred: boolean;
  /** For an inbound file (image / document / audio ...): what it is. Never a URL or provider id - the bytes come from GET /whatsapp/messages/:id/media. Null for messages with no file. */
  media: MessageMediaInfo | null;
}

export interface MessageMediaInfo {
  kind: "image" | "video" | "audio" | "document" | "sticker" | "unknown";
  mimeType: string | null;
  filename: string | null;
}

// ---- WhatsApp-style per-message actions ----

export interface StarMessageResult {
  id: string;
  starred: boolean;
}

export interface DeleteForMeResult {
  id: string;
  hidden: boolean;
}

export interface BulkDeleteForMeResult {
  hidden: number;
}

export interface ForwardMessageResult {
  id: string;
}

export interface Pagination {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}

export interface WhatsAppMessageListResult {
  items: WhatsAppMessageHistoryItem[];
  pagination: Pagination;
}

// ---- Central WhatsApp Inbox conversation list ----

export interface ListConversationsParams {
  page: number;
  pageSize: number;
  search?: string;
  // false/omitted: the normal inbox (archived hidden). true: only archived conversations.
  archived?: boolean;
}

export type ConversationMode = "AI" | "HUMAN";
export type OrderConversationState =
  | "DISCOVERY"
  | "PRODUCT_SELECTED"
  | "QUANTITY_SELECTED"
  | "CUSTOMER_DETAILS"
  | "ADDRESS_REQUIRED"
  | "ADDRESS_CONFIRMED"
  | "PAYMENT_METHOD"
  | "ORDER_REVIEW"
  | "CUSTOMER_CONFIRMED"
  | "ORDER_CREATED";

export interface ConversationSummary {
  leadId: string;
  leadNumber: string;
  name: string;
  mobile: string | null;
  lastMessage: {
    id: string;
    direction: WhatsAppDirection;
    messageType: string;
    status: WhatsAppMessageStatus;
    body: string | null;
    templateName: string | null;
    at: string;
  };
  awaitingReply: boolean;
  mode: ConversationMode;
  assignedTo: { id: string; name: string } | null;
  orderState: OrderConversationState;
  unreadCount: number;
  archived: boolean;
}

/** A phone number no lead has: shown read-only rather than hidden. */
export interface UnmatchedConversation {
  phone: string;
  messageCount: number;
  lastMessage: { id: string; direction: ConversationSummary["lastMessage"]["direction"]; body: string | null; at: string };
}

export interface ConversationListResult {
  unmatched?: UnmatchedConversation[];
  items: ConversationSummary[];
  pagination: Pagination;
}

/** Conversations (not messages) waiting for a staff reply - the numbers beside the Inbox and Lead Distributors tabs. Kept in sync with backend whatsapp.pending-replies.ts. */
export interface PendingReplyCounts {
  inbox: number;
  distributors: number;
}
