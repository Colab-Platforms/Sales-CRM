import axios from "axios";
import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { whatsappLeadBulkApi } from "../endpoints/whatsapp-lead-bulk.api";
import type { LeadBulkDisplayStatus, ListDistributorParams } from "../types/whatsapp-lead-bulk.types";

export const whatsappLeadBulkKeys = {
  all: ["whatsapp-lead-bulk"] as const,
  job: (id: string) => [...whatsappLeadBulkKeys.all, "job", id] as const,
  recipients: (id: string, params: { page: number; status?: LeadBulkDisplayStatus }) => [...whatsappLeadBulkKeys.all, "recipients", id, params] as const,
  distributors: (params: ListDistributorParams) => [...whatsappLeadBulkKeys.all, "distributors", params] as const,
};

function retryUnlessClientError(failureCount: number, error: unknown): boolean {
  if (axios.isAxiosError(error) && error.response && error.response.status < 500) return false;
  return failureCount < 2;
}

/** How often a running job is re-read: quickly while sending, never once it is finished. */
export const JOB_POLL_MS = 2000;
export const isJobActive = (status: string | undefined): boolean => status === "RUNNING";

export function leadBulkJobQueryOptions(id: string | null) {
  return queryOptions({
    queryKey: whatsappLeadBulkKeys.job(id ?? ""),
    queryFn: () => whatsappLeadBulkApi.get(id!),
    enabled: Boolean(id),
    retry: retryUnlessClientError,
    // Delivered / read arrive from Meta's webhook after the job itself is done, so a finished job is read once more when reopened, not polled.
    refetchInterval: (query) => (isJobActive(query.state.data?.status) ? JOB_POLL_MS : false),
  });
}

export function leadBulkRecipientsQueryOptions(id: string | null, params: { page: number; status?: LeadBulkDisplayStatus }, poll: boolean) {
  return queryOptions({
    queryKey: whatsappLeadBulkKeys.recipients(id ?? "", params),
    queryFn: () => whatsappLeadBulkApi.recipients(id!, { pageSize: 20, ...params }),
    enabled: Boolean(id),
    placeholderData: keepPreviousData,
    refetchInterval: poll ? JOB_POLL_MS * 2 : false,
    retry: retryUnlessClientError,
  });
}

export function distributorConversationsQueryOptions(params: ListDistributorParams) {
  return queryOptions({
    queryKey: whatsappLeadBulkKeys.distributors(params),
    queryFn: () => whatsappLeadBulkApi.listDistributors(params),
    staleTime: 10_000,
    placeholderData: keepPreviousData,
    retry: retryUnlessClientError,
  });
}
