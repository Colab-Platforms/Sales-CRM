import { useMutation, useQueryClient } from "@tanstack/react-query";
import { whatsappConversationApi } from "../endpoints/whatsapp-conversation.api";
import { whatsappConversationKeys } from "../queries/whatsapp-conversation.queries";
import { whatsappHistoryKeys } from "../queries/whatsapp-history.queries";
import { whatsappLeadBulkKeys } from "../queries/whatsapp-lead-bulk.queries";
import type { ConversationDetail } from "../types/whatsapp-conversation.types";

function useConversationAction<TVariables = void>(fn: (leadId: string, variables: TVariables) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation<unknown, unknown, { leadId: string; variables: TVariables }>({
    mutationFn: ({ leadId, variables }) => fn(leadId, variables),
    onSuccess: (_data, { leadId }) => {
      queryClient.invalidateQueries({ queryKey: whatsappConversationKeys.detail(leadId) });
      queryClient.invalidateQueries({ queryKey: whatsappConversationKeys.capability(leadId) });
      queryClient.invalidateQueries({ queryKey: whatsappHistoryKeys.all });
      // the Lead Distributors tab shows the same conversations (unread counts, last message)
      queryClient.invalidateQueries({ queryKey: whatsappLeadBulkKeys.all });
    },
  });
}

export function useMarkConversationReadMutation() {
  return useConversationAction<void>((leadId) => whatsappConversationApi.markRead(leadId));
}

export function useAssignConversationMutation() {
  return useConversationAction<{ userId: string }>((leadId, { userId }) => whatsappConversationApi.assign(leadId, userId));
}

export function useHandoffConversationMutation() {
  return useConversationAction<void>((leadId) => whatsappConversationApi.handoff(leadId));
}

export function useReturnConversationToAiMutation() {
  return useConversationAction<void>((leadId) => whatsappConversationApi.returnToAi(leadId));
}

// Archive/unarchive change which list a conversation appears in, so the conversation LIST (whatsappHistoryKeys)
// is invalidated as well as this conversation's own detail (useConversationAction already does both).
export function useArchiveConversationMutation() {
  return useConversationAction<void>((leadId) => whatsappConversationApi.archive(leadId));
}

export function useUnarchiveConversationMutation() {
  return useConversationAction<void>((leadId) => whatsappConversationApi.unarchive(leadId));
}

export function useSendConversationTextMutation() {
  return useConversationAction<{ text: string; replyToMessageId?: string }>((leadId, { text, replyToMessageId }) => whatsappConversationApi.sendText(leadId, text, replyToMessageId));
}

export function useConfirmOrderDraftMutation() {
  const queryClient = useQueryClient();
  return useMutation<{ orderId: string }, unknown, { leadId: string }>({
    mutationFn: ({ leadId }) => whatsappConversationApi.confirmOrderDraft(leadId),
    onSuccess: (_data, { leadId }) => {
      queryClient.invalidateQueries({ queryKey: whatsappConversationKeys.detail(leadId) });
      queryClient.invalidateQueries({ queryKey: whatsappConversationKeys.draft(leadId) });
      queryClient.invalidateQueries({ queryKey: whatsappHistoryKeys.all });
    },
  });
}

export type { ConversationDetail };
