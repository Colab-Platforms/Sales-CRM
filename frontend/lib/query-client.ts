import { QueryClient, isServer } from "@tanstack/react-query";
import { readRetry, readRetryDelay } from "@/lib/api-errors";
import { pausePollingWhenIdle } from "@/lib/idle-focus";

const STALE_TIME_MS = 5 * 60 * 1000; // 5 minutes

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: STALE_TIME_MS,
        // Only a READ that got no usable answer is asked again, twice, with a growing delay. A refused, missing or broken request is not.
        retry: readRetry,
        retryDelay: readRetryDelay,
      },
      // A write (a WhatsApp send, a payment, a new lead ...) is never repeated automatically: it may already have happened.
      mutations: { retry: false },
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
    pausePollingWhenIdle();
  }
  return browserQueryClient;
}
