import { QueryClient, isServer } from "@tanstack/react-query";
import axios from "axios";

const STALE_TIME_MS = 5 * 60 * 1000; // 5 minutes

/**
 * A request that got no answer at all (the server restarting, a Wi-Fi drop, the laptop waking up) is retried for about half a minute with a growing pause,
 * so the page fills in by itself once the server is back instead of showing a red error. Real server answers (4xx / 5xx) keep the library default of 3 tries.
 */
const NO_ANSWER_RETRIES = 8;
const noAnswer = (error: unknown) => axios.isAxiosError(error) && !error.response;
export function shouldRetry(failureCount: number, error: unknown): boolean {
  return noAnswer(error) ? failureCount < NO_ANSWER_RETRIES : failureCount < 3;
}
export const retryDelay = (attempt: number) => Math.min(1000 * 2 ** attempt, 5000);

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: STALE_TIME_MS,
        retry: shouldRetry,
        retryDelay,
        refetchOnReconnect: "always",
      },
    },
  });
}

let browserQueryClient: QueryClient | undefined;

// Server: always create a fresh client per request, never share across requests.
// Browser: reuse a single client so navigations don't lose the cache.
export function getQueryClient() {
  if (isServer) {
    return makeQueryClient();
  }
  if (!browserQueryClient) {
    browserQueryClient = makeQueryClient();
  }
  return browserQueryClient;
}
