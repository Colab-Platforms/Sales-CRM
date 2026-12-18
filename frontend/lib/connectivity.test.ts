import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { apiErrorMessage, classifyApiError, describeFailure, isTransientRead, readRetry, readRetryDelay, safePath } from "./api-errors";
import { createConnectivityMonitor, probeHealth, RECENT_OK_MS, RETRY_DELAYS_MS, type ProbeResult } from "./connectivity";

const err = (o: { method?: string; status?: number; data?: unknown; headers?: Record<string, string>; code?: string; url?: string }) => ({ isAxiosError: true, code: o.code, config: { method: o.method ?? "get", url: o.url ?? "/leads" }, response: o.status ? { status: o.status, data: o.data, headers: o.headers ?? {} } : undefined });
const network = (method = "get") => err({ method, code: "ERR_NETWORK" });

describe("API errors are told apart", () => {
  const cases: [string, unknown, boolean, string, RegExp][] = [
    ["device offline", network(), false, "offline", /offline/],
    ["time limit", err({ code: "ECONNABORTED" }), true, "timeout", /took too long/],
    ["cancelled", err({ code: "ERR_CANCELED" }), true, "cancelled", /cancelled/],
    ["no response (down, reset, CORS)", network(), true, "network", /No response from the server/],
    ["gateway page", err({ status: 502, data: "<html>" }), true, "gateway", /temporarily unavailable \(HTTP 502\)/],
    ["database", err({ status: 503, data: { message: "The system database is temporarily unavailable. Please try again in a few minutes." }, headers: { "x-error-category": "database" } }), true, "database", /database is temporarily unavailable/],
    ["application exception", err({ status: 500, data: { message: "Something went wrong on the server." }, headers: { "x-request-id": "abcdef12-0000" } }), true, "server", /Something went wrong on the server\. \(reference abcdef12\)/],
    ["missing route", err({ status: 404, data: { message: "Route not found" } }), true, "route", /missing API route/],
    ["missing record", err({ status: 404, data: { message: "Lead not found" } }), true, "client", /^Lead not found$/],
    ["expired session", err({ status: 401, data: { message: "Session expired. Please sign in again." } }), true, "auth", /Session expired/],
    ["401 without a message", err({ status: 401 }), true, "auth", /session has expired/],
    ["forbidden", err({ status: 403 }), true, "forbidden", /permission/],
    ["an application 503 is not a gateway error", err({ status: 503, data: { message: "Meta WhatsApp Cloud API is not configured" } }), true, "server", /^Meta WhatsApp Cloud API is not configured$/],
  ];
  for (const [name, error, online, kind, message] of cases) {
    it(name, () => {
      assert.equal(classifyApiError(error, online), kind);
      assert.match(apiErrorMessage(error, "Could not load.", online), message);
    });
  }

  it("only a connection problem ever says the server did not respond; a sign-in or application problem never does", () => {
    for (const status of [400, 401, 403, 404, 409, 422, 500]) assert.doesNotMatch(apiErrorMessage(err({ status, data: { message: "x happened" } })), /No response|reach the server/);
  });

  it("for a write that got no answer it says the outcome is unknown, never just 'try again'", () => {
    for (const error of [network("post"), err({ method: "post", code: "ECONNABORTED" }), err({ method: "patch", status: 502 })]) assert.match(apiErrorMessage(error), /not known whether this action went through/);
    assert.doesNotMatch(apiErrorMessage(network("get")), /not known whether/);
  });

  it("a failed sign-in renewal is reported as a connection problem that keeps the session", () => {
    const error = Object.assign(err({ status: 401, data: { message: "Invalid or expired token" } }), { sessionRenewFailed: true });
    assert.equal(classifyApiError(error), "network");
    assert.match(apiErrorMessage(error), /still signed in/);
  });
});

describe("automatic retry: reads only, bounded", () => {
  it("retries a read that got no answer or hit a gateway error, twice, with growing capped delays", () => {
    for (const e of [network(), err({ status: 502 }), err({ status: 504 })]) {
      assert.equal(isTransientRead(e), true);
      assert.deepEqual([0, 1, 2, 3].map((n) => readRetry(n, e)), [true, true, false, false]);
    }
    assert.deepEqual([0, 1, 2, 5, 10].map(readRetryDelay), [1000, 2000, 4000, 8000, 8000]);
  });

  it("NEVER retries a write (send, payment, new lead ...), whatever went wrong", () => {
    for (const method of ["post", "put", "patch", "delete"]) for (const e of [network(method), err({ method, status: 502 }), err({ method, status: 503 }), err({ method, code: "ECONNABORTED" })]) assert.equal(readRetry(0, e), false, `${method}`);
  });

  it("does not retry a refused, missing or broken request, a timeout, a database outage or a non-HTTP error", () => {
    for (const e of [err({ status: 400 }), err({ status: 401 }), err({ status: 403 }), err({ status: 404 }), err({ status: 500 }), err({ code: "ECONNABORTED" }), err({ code: "ERR_CANCELED" }), err({ status: 503, headers: { "x-error-category": "database" }, data: { message: "db" } }), new Error("x")]) assert.equal(readRetry(0, e), false);
  });
});

describe("diagnostics carry no personal data", () => {
  it("removes ids, phone numbers, e-mail addresses and query strings from the path", () => {
    assert.equal(safePath("/lead/leads/3f2b1c9a-1111-4222-8333-444455556666?search=Priya"), "/lead/leads/:id");
    assert.equal(safePath("https://api.example/api/abandonments/by-phone/%2B919876543210"), "/api/abandonments/by-phone/:id");
    assert.equal(safePath("/orders/live/count"), "/orders/live/count");
    const record = describeFailure(err({ status: 500, url: "/customers/priya@example.com?mobile=9876543210", headers: { "x-request-id": "rid-1" }, data: { message: "secret detail" } }), true, 1000, 1500);
    assert.deepEqual([record.kind, record.method, record.path, record.status, record.requestId, record.durationMs], ["server", "GET", "/customers/:id", 500, "rid-1", 500]);
    assert.doesNotMatch(JSON.stringify(record), /priya|9876543210|secret detail/);
  });
});

/** A monitor with a scripted health check and a manual clock. */
function rig(results: ProbeResult[], online = true) {
  let time = 100_000;
  let probes = 0;
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  let release: (() => void) | null = null;
  let hold = false;
  const monitor = createConnectivityMonitor({
    probe: async () => { probes++; if (hold) await new Promise<void>((r) => (release = r)); return results.shift() ?? "ok"; },
    isOnline: () => online,
    now: () => time,
    setTimer: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return t; },
    clearTimer: (t) => { (t as { cancelled: boolean }).cancelled = true; },
  });
  const tick = async () => { const t = timers.filter((x) => !x.cancelled).pop()!; t.cancelled = true; time += t.ms; t.fn(); await new Promise((r) => setImmediate(r)); };
  return { monitor, timers, tick, probes: () => probes, advance: (ms: number) => (time += ms), hold: () => (hold = true), release: () => { hold = false; release?.(); } };
}

describe("connectivity monitor", () => {
  it("one failing request with a healthy server never makes the app look disconnected, and is not re-checked for a few seconds", async () => {
    const r = rig(["ok", "ok"]);
    await r.monitor.reportFailure();
    assert.equal(r.monitor.getState().status, "online");
    await r.monitor.reportFailure();
    assert.equal(r.probes(), 1);
    r.advance(RECENT_OK_MS + 1);
    await r.monitor.reportFailure();
    assert.equal(r.probes(), 2);
    assert.equal(r.timers.length, 0, "no polling while healthy");
  });

  it("many requests failing together run ONE health check", async () => {
    const r = rig(["unreachable"]);
    r.hold();
    const all = Array.from({ length: 25 }, () => r.monitor.reportFailure());
    r.release();
    await Promise.all(all);
    assert.equal(r.probes(), 1);
    await r.monitor.reportFailure();
    assert.equal(r.probes(), 1, "already reconnecting: the schedule decides the next check");
  });

  it("temporary outage: reconnects with growing capped delays, then reports the recovery once and returns to normal", async () => {
    const r = rig(["unreachable", "unreadable", "unreachable", "error", "unreachable", "unreachable", "unreachable", "ok"]);
    let restored = 0;
    r.monitor.onRestored(() => restored++);
    await r.monitor.reportFailure();
    assert.deepEqual([r.monitor.getState().status, r.monitor.getState().reason], ["reconnecting", "unreachable"]);
    const waits: number[] = [];
    while (r.monitor.getState().status === "reconnecting") { waits.push(r.timers.filter((t) => !t.cancelled).pop()!.ms); await r.tick(); }
    assert.deepEqual(waits, [...RETRY_DELAYS_MS, 30_000, 30_000]);
    assert.equal(r.monitor.getState().status, "restored");
    assert.equal(restored, 1);
    await r.tick();
    assert.equal(r.monitor.getState().status, "online");
  });

  it("'Retry now' checks at once and cancels the waiting timer; an offline device is named as the reason", async () => {
    const r = rig(["unreachable", "ok"], false);
    await r.monitor.reportFailure();
    assert.equal(r.monitor.getState().reason, "offline");
    await r.monitor.retryNow();
    assert.equal(r.monitor.getState().status, "restored");
    assert.equal(r.probes(), 2);
    assert.equal(r.timers[0]!.cancelled, true);
  });

  it("the health check distinguishes: healthy, error status, answered-but-unreadable (gateway page / CORS), and nothing at all", async () => {
    const fake = (cors: "ok" | "503" | "throw", noCors: "ok" | "throw" = "ok") => {
      const seen: string[] = [];
      const f = (async (url: string, init: RequestInit) => {
        seen.push(`${init.mode} ${url} ${init.credentials}`);
        const how = init.mode === "no-cors" ? noCors : cors;
        if (how === "throw") throw new TypeError("Failed to fetch");
        return { ok: how === "ok" } as Response;
      }) as unknown as typeof fetch;
      return { f, seen };
    };
    assert.equal(await probeHealth("https://x/api", fake("ok").f), "ok");
    assert.equal(await probeHealth("https://x/api", fake("503").f), "error");
    assert.equal(await probeHealth("https://x/api", fake("throw", "ok").f), "unreadable");
    assert.equal(await probeHealth("https://x/api", fake("throw", "throw").f), "unreachable");
    const s = fake("ok");
    await probeHealth("https://x/api", s.f);
    assert.deepEqual(s.seen, ["cors https://x/api/health omit"], "the public liveness route only, with no credentials");
  });
});
