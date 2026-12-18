import { apiClient } from "../client";
import type { ApiEnvelope } from "../types/common.types";

// Customer Message (Report Automation page): a manual WhatsApp template message to selected CRM contacts. Admin / Manager only on the server.

export interface CustomerTemplateField { name: string; label: string; position: number }
export interface CustomerTemplate { id: string; name: string; language: string; category: string | null; body: string; lastSyncedAt: string | null; fields: CustomerTemplateField[]; sendProblem?: string | null; unsupportedPlaceholders?: string[]; structureProblems?: string[]; parts?: TemplateParts }
/** The template's fixed header, footer and button labels (they need nothing at send time). */
export interface TemplateParts { header: string | null; footer: string | null; buttons: string[] }
export interface ReportContact { id: string; name: string; phone: string; dailyReportEnabled: boolean }
export interface SavedContacts { contacts: CustomerContact[]; total: number; truncated: boolean; reportRecipients: ReportContact[]; /** The caller's own private saved recipients (any number they chose; never anyone else's). */ privateContacts: CustomerContact[] }
export interface PreviousContact extends CustomerContact { lastMessagedAt: string }
export interface AddContactResult { outcome: "CREATED" | "SAVED_EXISTING" | "SAVED_PRIVATE"; contact: CustomerContact }
export interface CustomerContact { id: string; name: string; phone: string }
export interface CustomerPreview { ok: boolean; errors: string[]; text: string; parts?: TemplateParts; fields: CustomerTemplateField[]; values: { name: string; value: string }[]; reviewToken: string }

export type CustomerMessageStatus = "SCHEDULED" | "QUEUED" | "SENDING" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "UNCERTAIN" | "CANCELLED";
export type CustomerBatchStatus = "SCHEDULED" | "PROCESSING" | "COMPLETED" | "CANCELLED";

export interface CustomerRecipientRow {
  id: string;
  leadId: string | null;
  name: string | null;
  phone: string;
  status: CustomerMessageStatus;
  attempts: number;
  providerMessageId: string | null;
  error: string | null;
  queuedAt: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  /** When the row last changed - for an UNCERTAIN message, about when the send was attempted. */
  updatedAt: string;
}

export interface CustomerMessageBatch {
  id: string;
  status: CustomerBatchStatus;
  templateName: string;
  templateLanguage: string;
  previewText: string;
  scheduledFor: string | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  recipients: CustomerRecipientRow[];
  counts?: Record<CustomerMessageStatus, number>;
  reused?: boolean;
}

export interface CreateCustomerMessageInput {
  templateId: string;
  values: Record<string, string>;
  leadIds: string[];
  reportRecipientIds?: string[];
  contactIds?: string[];
  sendAt: string | null;
  idempotencyKey: string;
  /** From the preview the user confirmed. */
  reviewToken: string;
}

export const customerMessageApi = {
  async templates(): Promise<CustomerTemplate[]> {
    return (await apiClient.get<ApiEnvelope<CustomerTemplate[]>>("/report-automation/customer-messages/templates")).data.data;
  },
  async contacts(search: string): Promise<CustomerContact[]> {
    return (await apiClient.get<ApiEnvelope<CustomerContact[]>>("/report-automation/customer-messages/contacts", { params: { search, limit: 25 } })).data.data;
  },
  async savedContacts(search: string): Promise<SavedContacts> {
    return (await apiClient.get<ApiEnvelope<SavedContacts>>("/report-automation/customer-messages/saved-contacts", { params: { search } })).data.data;
  },
  async previousContacts(search: string): Promise<PreviousContact[]> {
    return (await apiClient.get<ApiEnvelope<PreviousContact[]>>("/report-automation/customer-messages/previous-contacts", { params: { search } })).data.data;
  },
  async addContact(input: { name: string; phone: string }): Promise<{ result: AddContactResult; message: string }> {
    const res = await apiClient.post<ApiEnvelope<AddContactResult>>("/report-automation/customer-messages/saved-contacts", input);
    return { result: res.data.data, message: res.data.message };
  },
  async saveExistingContact(leadId: string): Promise<{ contact: CustomerContact; alreadySaved: boolean }> {
    return (await apiClient.post<ApiEnvelope<{ contact: CustomerContact; alreadySaved: boolean }>>("/report-automation/customer-messages/saved-contacts/existing", { leadId })).data.data;
  },
  async removePrivateContact(id: string): Promise<void> {
    await apiClient.delete(`/report-automation/customer-messages/saved-contacts/private/${id}`);
  },
  async removeContact(leadId: string): Promise<void> {
    await apiClient.delete(`/report-automation/customer-messages/saved-contacts/${leadId}`);
  },
  async preview(templateId: string, values: Record<string, string>): Promise<CustomerPreview> {
    return (await apiClient.post<ApiEnvelope<CustomerPreview>>("/report-automation/customer-messages/preview", { templateId, values })).data.data;
  },
  async create(input: CreateCustomerMessageInput): Promise<CustomerMessageBatch> {
    return (await apiClient.post<ApiEnvelope<CustomerMessageBatch>>("/report-automation/customer-messages", input)).data.data;
  },
  async list(): Promise<CustomerMessageBatch[]> {
    return (await apiClient.get<ApiEnvelope<CustomerMessageBatch[]>>("/report-automation/customer-messages")).data.data;
  },
  async cancel(id: string): Promise<CustomerMessageBatch> {
    return (await apiClient.post<ApiEnvelope<CustomerMessageBatch>>(`/report-automation/customer-messages/${id}/cancel`)).data.data;
  },
};
