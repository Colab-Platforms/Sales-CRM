import axios from "axios";
import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { whatsappHistoryApi } from "../endpoints/whatsapp-history.api";
import type { ListConversationsParams, ListMessagesParams } from "../types/whatsapp-history.types";

export const whatsappHistoryKeys = {
  all: ["whatsapp-messages"] as const,
  list: (params: ListMessagesParams) => [...whatsappHistoryKeys.all, "list", params] as const,
  detail: (id: string) => [...whatsappHistoryKeys.all, "detail", id] as const,
  conversations: (params: ListConversationsParams) => [...whatsappHistoryKeys.all, "conversations", params] as const,
  // Under the same root as every message list, so any send/reply/read mutation that already refreshes the message history refreshes these numbers too.
  pendingCounts: () => [...whatsappHistoryKeys.all, "pending-counts"] as const,
  starred: (leadId?: string) => [...whatsappHistoryKeys.all, "starred", leadId ?? null] as const,
};

const STALE_TIME_MS = 30 * 1000;
const MAX_RETRIES = 2;

function retryUnlessClientError(failureCount: number, error: unknown): boolean {
  if (axios.isAxiosError(error) && error.response && error.response.status < 500) return false;
  return failureCount < MAX_RETRIES;
}

export function whatsappMessageListQueryOptions(params: ListMessagesParams) {
  return queryOptions({
    queryKey: whatsappHistoryKeys.list(params),
    queryFn: () => whatsappHistoryApi.list(params),
    staleTime: STALE_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryUnlessClientError,
  });
}

export function whatsappMessageDetailQueryOptions(id: string) {
  return queryOptions({
    queryKey: whatsappHistoryKeys.detail(id),
    queryFn: () => whatsappHistoryApi.get(id),
    staleTime: STALE_TIME_MS,
    retry: retryUnlessClientError,
  });
}

export function whatsappStarredMessagesQueryOptions(leadId?: string) {
  return queryOptions({
    queryKey: whatsappHistoryKeys.starred(leadId),
    queryFn: () => whatsappHistoryApi.listStarred(leadId),
    staleTime: STALE_TIME_MS,
    retry: retryUnlessClientError,
  });
}

export function pendingReplyCountsQueryOptions() {
  return queryOptions({
    queryKey: whatsappHistoryKeys.pendingCounts(),
    queryFn: () => whatsappHistoryApi.pendingReplyCounts(),
    staleTime: 5_000,
    retry: retryUnlessClientError,
  });
}

export function whatsappConversationListQueryOptions(params: ListConversationsParams) {
  return queryOptions({
    queryKey: whatsappHistoryKeys.conversations(params),
    queryFn: () => whatsappHistoryApi.listConversations(params),
    staleTime: STALE_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryUnlessClientError,
  });
}
