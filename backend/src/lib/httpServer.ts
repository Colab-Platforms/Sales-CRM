import type { Server } from "node:http";

// Node closes an idle keep-alive connection after 5 s by default. A proxy in front of the app (Render, behind Cloudflare) reuses connections for longer than that, so it can send a request down a
// connection Node is just closing: the proxy then answers 502 ("connection reset by peer"). Render's own troubleshooting guide for intermittent 502s on Node says to raise keepAliveTimeout and
// headersTimeout. headersTimeout must stay above keepAliveTimeout.
export const KEEP_ALIVE_TIMEOUT_MS = 120_000;
export const HEADERS_TIMEOUT_MS = 121_000;

export function configureServerTimeouts(server: Pick<Server, "keepAliveTimeout" | "headersTimeout">): void {
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
}
