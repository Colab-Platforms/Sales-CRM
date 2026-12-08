import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { managerAnalyticsApi, managerApi } from "../endpoints/manager.api";
import type { AnalyticsQuery } from "../types/manager-analytics.types";

/** How often dashboards and reports re-read their figures while open. */
const ANALYTICS_REFRESH_MS = 5 * 60_000;

export const managerKeys = {
  all: ["manager"] as const,
  groups: () => [...managerKeys.all, "groups"] as const,
  mySalespersons: () => [...managerKeys.all, "salespersons", "mine"] as const,
};

export function groupsQueryOptions() {
  return queryOptions({
    queryKey: managerKeys.groups(),
    queryFn: managerApi.listGroups,
  });
}

export function mySalespersonsQueryOptions() {
  return queryOptions({
    queryKey: managerKeys.mySalespersons(),
    queryFn: managerApi.listMySalespersons,
  });
}

export const managerAnalyticsKeys = {
  overview: (q: AnalyticsQuery) => [...managerKeys.all, "analytics", q] as const,
  salesperson: (id: string, q: AnalyticsQuery) => [...managerKeys.all, "analytics", "salesperson", id, q] as const,
};

export function managerAnalyticsQueryOptions(q: AnalyticsQuery) {
  return queryOptions({
    queryKey: managerAnalyticsKeys.overview(q),
    queryFn: ({ signal }) => managerAnalyticsApi.overview(q, signal),
    placeholderData: keepPreviousData,
    // Live figures: re-read every minute while the tab is open (paused in background tabs).
    refetchInterval: ANALYTICS_REFRESH_MS,
  });
}

export function salespersonAnalyticsQueryOptions(id: string, q: AnalyticsQuery) {
  return queryOptions({
    queryKey: managerAnalyticsKeys.salesperson(id, q),
    queryFn: ({ signal }) => managerAnalyticsApi.salesperson(id, q, signal),
    placeholderData: keepPreviousData,
    refetchInterval: ANALYTICS_REFRESH_MS,
  });
}
