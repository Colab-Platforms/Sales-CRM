import { useMutation, useQueryClient } from "@tanstack/react-query";
import { whatsappLeadBulkApi } from "../endpoints/whatsapp-lead-bulk.api";
import { whatsappHistoryKeys } from "../queries/whatsapp-history.queries";
import { whatsappKeys } from "../queries/whatsapp.queries";
import { whatsappLeadBulkKeys } from "../queries/whatsapp-lead-bulk.queries";
import type { LeadBulkCreateInput, LeadBulkPreview, LeadBulkPreviewInput, LeadBulkProgress } from "../types/whatsapp-lead-bulk.types";

export function useLeadBulkPreviewMutation() {
  return useMutation<LeadBulkPreview, unknown, LeadBulkPreviewInput>({ mutationFn: (input) => whatsappLeadBulkApi.preview(input) });
}

export function useLeadBulkCreateMutation() {
  const queryClient = useQueryClient();
  return useMutation<LeadBulkProgress, unknown, LeadBulkCreateInput>({
    mutationFn: (input) => whatsappLeadBulkApi.create(input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: whatsappLeadBulkKeys.all });
      queryClient.invalidateQueries({ queryKey: whatsappKeys.all });
      queryClient.invalidateQueries({ queryKey: whatsappHistoryKeys.all });
    },
  });
}

export function useLeadBulkCancelMutation() {
  const queryClient = useQueryClient();
  return useMutation<LeadBulkProgress, unknown, string>({
    mutationFn: (id) => whatsappLeadBulkApi.cancel(id),
    onSuccess: (job) => queryClient.invalidateQueries({ queryKey: whatsappLeadBulkKeys.job(job.id) }),
  });
}
