import { apiClient } from "../client";
import type { ApiEnvelope } from "../types/common.types";
import type { DistributorConversationList, LeadBulkCreateInput, LeadBulkDisplayStatus, LeadBulkPreview, LeadBulkPreviewInput, LeadBulkProgress, LeadBulkRecipientList, ListDistributorParams } from "../types/whatsapp-lead-bulk.types";

export const whatsappLeadBulkApi = {
  async preview(input: LeadBulkPreviewInput): Promise<LeadBulkPreview> {
    // resolving a large selection and checking every lead can take a moment
    const res = await apiClient.post<ApiEnvelope<LeadBulkPreview>>("/whatsapp/lead-bulk/preview", input, { timeout: 120_000 });
    return res.data.data;
  },
  async create(input: LeadBulkCreateInput): Promise<LeadBulkProgress> {
    const res = await apiClient.post<ApiEnvelope<LeadBulkProgress>>("/whatsapp/lead-bulk/jobs", input, { timeout: 120_000 });
    return res.data.data;
  },
  async get(id: string): Promise<LeadBulkProgress> {
    const res = await apiClient.get<ApiEnvelope<LeadBulkProgress>>(`/whatsapp/lead-bulk/jobs/${id}`);
    return res.data.data;
  },
  async recipients(id: string, params: { page: number; pageSize: number; status?: LeadBulkDisplayStatus }): Promise<LeadBulkRecipientList> {
    const res = await apiClient.get<ApiEnvelope<LeadBulkRecipientList>>(`/whatsapp/lead-bulk/jobs/${id}/recipients`, { params });
    return res.data.data;
  },
  async cancel(id: string): Promise<LeadBulkProgress> {
    const res = await apiClient.post<ApiEnvelope<LeadBulkProgress>>(`/whatsapp/lead-bulk/jobs/${id}/cancel`);
    return res.data.data;
  },
  async listDistributors(params: ListDistributorParams): Promise<DistributorConversationList> {
    const res = await apiClient.get<ApiEnvelope<DistributorConversationList>>("/whatsapp/distributors/conversations", { params });
    return res.data.data;
  },
};
