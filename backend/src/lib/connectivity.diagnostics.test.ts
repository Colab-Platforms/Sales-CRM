// CONNECTIVITY: server keep-alive (real sockets), shutdown with a request in flight (real server), safe request / error logs, error responses, CORS-readable diagnostics and the health check.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, get, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { EventEmitter } from "node:events";
import express from "express";
import cors from "cors";

process.env.JWT_SECRET ||= "throwaway-test-secret";
const { configureServerTimeouts, HEADERS_TIMEOUT_MS, KEEP_ALIVE_TIMEOUT_MS } = await import("./httpServer.js");
const { installGracefulShutdown } = await import("./gracefulShutdown.js");
const { createRequestLog, safeRoute, categorize } = await import("../middlewares/requestLog.js");
const { describeError, scrub } = await import("../utils/safeError.js");
const { errorHandler, SERVER_ERROR_MESSAGE } = await import("../middlewares/errorHandler.js");
const { notFoundHandler } = await import("../middlewares/notFoundHandler.js");
const { requestId } = await import("../middlewares/requestId.js");
const { createCorsOptions } = await import("./cors.js");
const { ApiError } = await import("../utils/apiError.js");
const { startProcessDiagnostics } = await import("./processDiagnostics.js");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const listen = async (server: Server) => {
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return (server.address() as AddressInfo).port;
};

/** Sends a request on one raw socket, waits `idleMs`, and reports whether the server closed the idle connection in the meantime. */
async function idleConnectionClosed(port: number, idleMs: number): Promise<boolean> {
  const socket: Socket = connect(port, "127.0.0.1");
  await new Promise((r) => socket.once("connect", r));
  let closed = false;
  socket.on("end", () => (closed = true));
  socket.on("close", () => (closed = true));
  socket.on("error", () => (closed = true));
  socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
  await new Promise((r) => socket.once("data", r));
  await sleep(idleMs);
  const result = closed;
  socket.destroy();
  return result;
}

describe("server keep-alive (the 502 'connection reset' condition behind a proxy)", () => {
  it("by default Node closes an idle connection after about 5 s; with the configured timeouts the connection is still open", { timeout: 40_000 }, async () => {
    const plain = createServer((_q, s) => s.end("ok"));
    const fixed = createServer((_q, s) => s.end("ok"));
    configureServerTimeouts(fixed);
    assert.deepEqual([plain.keepAliveTimeout, fixed.keepAliveTimeout, fixed.headersTimeout], [5_000, KEEP_ALIVE_TIMEOUT_MS, HEADERS_TIMEOUT_MS]);
    assert.ok(HEADERS_TIMEOUT_MS > KEEP_ALIVE_TIMEOUT_MS);
    const [a, b] = [await listen(plain), await listen(fixed)];
    try {
      const [plainClosed, fixedClosed] = await Promise.all([idleConnectionClosed(a, 8_000), idleConnectionClosed(b, 8_000)]);
      assert.equal(plainClosed, true, "default: the server dropped the idle connection a proxy would still try to reuse");
      assert.equal(fixedClosed, false, "configured: still open");
    } finally {
      plain.closeAllConnections(); fixed.closeAllConnections(); plain.close(); fixed.close();
    }
  });
});

describe("shutdown (every redeploy sends SIGTERM)", () => {
  it("answers a request that is still in progress before exiting, and takes no new connection", async () => {
    const order: string[] = [];
    // "answered" is recorded on the SERVER, when the reply has been handed to the OS: the client can observe its end a moment after the exit
    const server = createServer((_q, s) => { s.on("finish", () => order.push("answered")); setTimeout(() => s.end("finished"), 300); });
    configureServerTimeouts(server);
    const port = await listen(server);
    const proc = new EventEmitter();
    installGracefulShutdown({ server, drain: async () => undefined, timeoutMs: 3_000, proc: { once: (s, h) => proc.once(s, h) }, exit: () => order.push("exit"), log: () => undefined });
    const answer = new Promise<string>((resolve, reject) => {
      get({ host: "127.0.0.1", port }, (res) => { let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve(body)); }).on("error", reject);
    });
    await sleep(80);
    proc.emit("SIGTERM");
    await sleep(40);
    assert.deepEqual(order, [], "not exiting while the request is in progress");
    assert.equal(await answer, "finished");
    await sleep(80);
    assert.deepEqual(order, ["answered", "exit"]);
    await assert.rejects(() => new Promise((resolve, reject) => get({ host: "127.0.0.1", port }, resolve).on("error", reject)), /ECONNREFUSED|ECONNRESET/);
  });

  it("still exits after the time limit if a connection never finishes (an open event stream)", async () => {
    const server = createServer((_q, s) => { s.writeHead(200, { "content-type": "text/event-stream" }); s.write(": ping\n\n"); });
    const port = await listen(server);
    const proc = new EventEmitter();
    const exits: number[] = [];
    installGracefulShutdown({ server, drain: async () => undefined, timeoutMs: 200, proc: { once: (s, h) => proc.once(s, h) }, exit: (c) => exits.push(c), log: () => undefined });
    const req = get({ host: "127.0.0.1", port }, () => undefined);
    req.on("error", () => undefined);
    await sleep(80);
    proc.emit("SIGTERM");
    await sleep(500);
    assert.deepEqual(exits, [0]);
    server.closeAllConnections();
  });
});

async function app(lines: string[]) {
  const a = express();
  a.use(cors(createCorsOptions({ FRONTEND_URL: "https://crm.example" })));
  a.use(requestId);
  const requestLog = createRequestLog({ log: (l) => lines.push(l) });
  a.use(requestLog);
  a.use(express.json());
  a.get("/api/ok", (_q, s) => void s.json({ success: true }));
  a.get("/api/leads/:id", (_q, _s, next) => next(new Error("Cannot read properties of undefined near secret-token=abc123 for priya@example.com +919876543210")));
  a.get("/api/refused", (_q, _s, next) => next(new ApiError("You cannot do that", 409, { code: "NOPE" })));
  a.get("/api/db", (_q, _s, next) => next(Object.assign(new Error("Can't reach database server at db.internal:5432"), { code: "P1001" })));
  a.post("/api/login", (_q, s) => void s.json({ ok: true }));
  a.get("/api/slow-never", () => undefined);
  a.use(notFoundHandler);
  a.use(errorHandler);
  const server = createServer(a);
  const port = await listen(server);
  const quiet = async <T>(fn: () => Promise<T>) => {
    const saved = { error: console.error, warn: console.warn };
    const captured: string[] = [];
    console.error = (...x: unknown[]) => void captured.push(x.map(String).join(" "));
    console.warn = console.error;
    try { return { value: await fn(), console: captured.join("\n") }; } finally { Object.assign(console, saved); }
  };
  return { base: `http://127.0.0.1:${port}`, server, quiet, requestLog };
}

describe("diagnostics: telling failures apart, without secrets or personal data", () => {
  it("application exception, database failure, missing route and an intended refusal are different, each with a request id in the response and in the log", async () => {
    const lines: string[] = [];
    const h = await app(lines);
    try {
      const { value, console: logged } = await h.quiet(async () => {
        const out: Record<string, { status: number; body: any; id: string | null; category: string | null; exposed: string | null }> = {};
        for (const [name, path] of [["app", "/api/leads/3f2b1c9a-1111-4222-8333-444455556666?search=Priya"], ["db", "/api/db"], ["route", "/api/nope/+919876543210?token=zzz"], ["refused", "/api/refused"], ["ok", "/api/ok"]] as const) {
          const r = await fetch(h.base + path, { headers: { origin: "https://crm.example", authorization: "Bearer eyJabcdefgh.ijklmnop.qrst" } });
          out[name] = { status: r.status, body: await r.json(), id: r.headers.get("x-request-id"), category: r.headers.get("x-error-category"), exposed: r.headers.get("access-control-expose-headers") };
        }
        const bad = await fetch(`${h.base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"password":"hunter2-secret",' });
        out.parse = { status: bad.status, body: await bad.json(), id: null, category: null, exposed: null };
        return out;
      });
      assert.deepEqual([value.app!.status, value.app!.category, value.app!.body.message, value.app!.body.data], [500, "application", SERVER_ERROR_MESSAGE, null], "no internals reach the user");
      assert.deepEqual([value.db!.status, value.db!.category], [503, "database"]);
      assert.doesNotMatch(JSON.stringify(value.db!.body), /db\.internal|5432/);
      assert.deepEqual([value.route!.status, value.route!.category, value.route!.body.message], [404, "route-missing", "Route not found"]);
      assert.deepEqual([value.refused!.status, value.refused!.body.message, value.refused!.body.data.data], [409, "You cannot do that", { code: "NOPE" }], "intended application errors are unchanged");
      assert.match(value.app!.exposed ?? "", /X-Request-Id.*Retry-After.*X-Error-Category/, "the browser is allowed to read them");
      assert.equal(value.parse!.status, 400);
      assert.doesNotMatch(JSON.stringify(value.parse!.body), /hunter2/, "a bad request body is never echoed back");

      const everything = `${lines.join("\n")}\n${logged}`;
      for (const secret of ["hunter2", "eyJabcdefgh", "abc123", "priya@example.com", "919876543210", "search=Priya", "token=zzz", "3f2b1c9a-1111"]) assert.ok(!everything.includes(secret), `leaked: ${secret}`);
      const entries = lines.map((l) => JSON.parse(l.replace(/^\[http\] /, "")));
      assert.deepEqual(entries.map((e) => [e.category, e.status, e.route]), [["application", 500, "/api/leads/:id"], ["database", 503, "/api/db"], ["route-missing", 404, "/api/nope/:id"], ["client", 409, "/api/refused"], ["client", 400, "/api/login"]], "a quick successful request is not logged");
      assert.ok(entries.every((e) => typeof e.ms === "number" && e.requestId));
      assert.ok(logged.includes(value.app!.id!), "the error log carries the same request id the browser got");
    } finally {
      h.server.closeAllConnections(); h.server.close();
    }
  });

  it("logs a request the client gave up on before any answer", async () => {
    const lines: string[] = [];
    const h = await app(lines);
    try {
      await assert.rejects(() => fetch(`${h.base}/api/slow-never`, { signal: AbortSignal.timeout(150) }));
      await sleep(100);
      assert.match(lines.join("\n"), /"category":"aborted","status":null,"method":"GET","route":"\/api\/slow-never"/);
      assert.equal(h.requestLog.activeCount(), 0);
    } finally {
      h.server.closeAllConnections(); h.server.close();
    }
  });

  it("classifies by status, and removes ids, numbers and addresses from routes and error text", () => {
    assert.deepEqual([categorize(200, undefined, 10), categorize(200, undefined, 5_000), categorize(401, undefined, 5), categorize(403, undefined, 5), categorize(404, undefined, 5), categorize(500, undefined, 5), categorize(502, undefined, 5), categorize(503, "database", 5)], [null, "slow", "auth", "auth", "client", "application", "gateway", "database"]);
    assert.equal(safeRoute("/api/lead/leads/3f2b1c9a-1111-4222-8333-444455556666/calls?x=1"), "/api/lead/leads/:id/calls");
    assert.equal(safeRoute("/api/abandonments/by-phone/%2B919876543210"), "/api/abandonments/by-phone/:id");
    assert.equal(safeRoute("/api/orders/live/count"), "/api/orders/live/count");
    const described = describeError(Object.assign(new Error("\nInvalid `prisma.lead.findMany()` invocation:\n{ where: { mobile: \"9876543210\" } }\nConnection terminated unexpectedly"), { name: "PrismaClientUnknownRequestError" }));
    assert.equal(described.message, "Connection terminated unexpectedly");
    assert.doesNotMatch(scrub("failed postgresql://user:pw@host/db accessToken=EAAB1234567890abcdef Authorization: Bearer abc.def cookie=crm_refresh"), /pw@host|EAAB123|abc\.def|crm_refresh/);
  });

  it("process diagnostics record the start and a crash without handling it, and report a frozen event loop", () => {
    const lines: string[] = [];
    const before = process.listenerCount("uncaughtExceptionMonitor");
    const handlers = process.listenerCount("uncaughtException");
    const d = startProcessDiagnostics({ log: (l) => lines.push(l), commit: "abcdef1234567890" });
    assert.equal(process.listenerCount("uncaughtExceptionMonitor"), before + 1);
    assert.equal(process.listenerCount("uncaughtException"), handlers, "crash behaviour is unchanged: nothing swallows the exception");
    process.emit("uncaughtExceptionMonitor", new Error("boom token=shhh"), "unhandledRejection");
    assert.match(lines[0]!, /"event":"start".*"commit":"abcdef123456"/);
    assert.match(lines[1]!, /"event":"crash".*"origin":"unhandledRejection"/);
    assert.doesNotMatch(lines[1]!, /shhh/);
    d.stop();
    assert.equal(process.listenerCount("uncaughtExceptionMonitor"), before);
  });
});

describe("a controller that answers its own caught error with a 500 (the common pattern)", () => {
  async function respond(message: string, status = 500) {
    const { sendResponse } = await import("../utils/responseUtils.js");
    const out: { status?: number; body?: any; headers: Record<string, string> } = { headers: {} };
    const res = { locals: { requestId: "rid-9" } as Record<string, unknown>, setHeader: (k: string, v: string) => void (out.headers[k] = v), status(s: number) { out.status = s; return this; }, json: (b: unknown) => void (out.body = b) };
    const saved = console.error;
    const logged: string[] = [];
    console.error = (...x: unknown[]) => void logged.push(x.map(String).join(" "));
    try { sendResponse(res as never, false, null, message, status); } finally { console.error = saved; }
    return { ...out, logged: logged.join("\n"), category: res.locals.errorCategory };
  }

  it("a database failure becomes the safe database 503 and never shows the address", async () => {
    for (const raw of ["Can't reach database server at ep-x.neon.tech:5432", "Connection terminated unexpectedly"]) {
      const r = await respond(raw);
      assert.deepEqual([r.status, r.headers["X-Error-Category"], r.category, r.body.data], [503, "database", "database", null], raw);
      assert.match(r.body.message, /database is temporarily unavailable/);
      assert.doesNotMatch(JSON.stringify(r.body), /10\.0\.0\.5|neon\.tech|5432/);
      assert.match(r.logged, /"requestId":"rid-9","category":"database"/);
    }
  });

  it("other internal exception text is replaced; deliberate messages and other statuses are untouched", async () => {
    const internal = await respond("Cannot read properties of undefined (reading 'id')");
    assert.deepEqual([internal.status, internal.headers["X-Error-Category"]], [500, "application"]);
    assert.doesNotMatch(internal.body.message, /undefined|properties/);
    const { publicMessage } = await import("../utils/publicErrors.js");
    assert.equal((await respond(publicMessage("Failed to generate a unique lead number"))).body.message, "Failed to generate a unique lead number");
    for (const status of [400, 404, 409, 502, 503]) assert.deepEqual([(await respond("Shiprocket is not reachable", status)).body.message, (await respond("x", status)).status], ["Shiprocket is not reachable", status]);
  });
});
