// Whole-API access matrix. Walks EVERY route of the real `/api` router (src/routes.ts) and, for each, runs the route-level middleware chain (requireAuth + requireRole + any path-scoped
// `router.use`) with a fake request - no handler, no database. It pins three things:
//   1. PUBLIC surface: the only routes reachable without a token are the allowlist below. A new unauthenticated route fails this test until someone consciously adds it.
//   2. ROLE matrix: which of ADMIN/MANAGER/HR/SALESPERSON/RECRUITER pass the gate of each route. Compared with routes.access-matrix.snapshot.json; any change to who can reach what shows up
//      as a diff in review. Regenerate on purpose with:  UPDATE_ACCESS_SNAPSHOT=1 npm test -- (this file)
//   3. Invariants: ADMIN is never narrower than any other role at the gate (except the explicit role-only routes), and the per-user module guard blocks exactly what it documents.
// Record-level scope (own leads / team) lives in the services and the db-tests; this is only the gate.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Role } from "../generated/prisma/enums.js";

process.env.JWT_SECRET ||= "throwaway-test-secret";
const { default: apiRouter } = await import("./routes.js");
const { requireAuth } = await import("./middlewares/auth.js");
const { signToken } = await import("./lib/jwt.js");
const { moduleAccessGuard, blockedModulesFor, moduleOfRequest } = await import("./lib/userModuleAccess.js");

// Mount points of src/routes.ts, in registration order. The test below fails if routes.ts gains or loses a mounted router, so this table cannot silently go stale.
const MOUNTS = [
  "/public/payment-qr", "/demo", "/auth",
  "/dashboard", "/admin", "/manager", "/orders-dashboard", "/orders", "/discounts", "/coupons", "/offers", "/products", "/customers", "/audit", "/whatsapp",
  "/payments", "/shipments", "/integrations", "/lead", "/segments", "/calling", "/tasks", "/delivery", "/abandonments", "/fastrr-recovery", "/recruitment",
  "/refund-requests", "/attendance", "/report-automation/cron", "/report-automation", "/tickets", "/performance-matrix", "/incentives",
] as const;

/** Routes that are public ON PURPOSE (webhooks with their own secret, sign-in, liveness, the signed QR image). Everything else must refuse a request with no token. */
const PUBLIC_ALLOWLIST = new Set<string>([
  "GET /health",
  "GET /public/payment-qr/:paymentId/:file", // signed QR image fetched by WhatsApp's servers; see whatsapp.payment-qr.ts
  "GET /abandonments/recordings/exports/:exportId/file", // browser download authorised by a signed, expiring link (u/e/s query params)
  "GET /integrations/webhooks/:provider", // Meta GET handshake, verified by token
  "POST /integrations/webhooks/:provider", // provider webhooks, verified by adapter-level signature
  "POST /calling/webhooks/callerdesk", // CallerDesk cannot send a JWT; verifyWebhookSecret
]);
/** Mount prefixes whose whole subtree handles its own auth (sign-in/refresh, demo mode, cron secret). Listed so a reviewer sees them; their routes are excluded from check 1 only. */
const SELF_AUTH_PREFIXES = ["/auth", "/demo", "/report-automation/cron"];

const ROLES = [Role.ADMIN, Role.MANAGER, Role.HR, Role.SALESPERSON, Role.RECRUITER] as const;
type Verdict = "allow" | "deny" | "other-auth";

interface Layer {
  route?: { path: string; methods: Record<string, boolean>; stack: { handle: (...a: unknown[]) => unknown }[] };
  handle: ((...a: unknown[]) => unknown) & { stack?: Layer[] };
  match(p: string): boolean;
}
interface RouteInfo { method: string; path: string; chain: ((...a: unknown[]) => unknown)[] }

/** Concrete URL for a route pattern, so path-scoped `router.use(prefix, mw)` layers can be matched exactly as Express would. */
const sampleOf = (p: string) => p.replace(/:[A-Za-z0-9_]+\??/g, "x").replace(/\*[A-Za-z0-9_]*/g, "x") || "/";

function collect(root: { stack: Layer[] }): RouteInfo[] {
  const out: RouteInfo[] = [];
  const mountedRouters = root.stack.filter((l) => !l.route && l.handle.stack);
  assert.equal(mountedRouters.length, MOUNTS.length, "src/routes.ts mounts a different number of routers than MOUNTS in this test - update MOUNTS (and review the new router's access)");
  // direct routes on the root (/health, /health/db)
  for (const layer of root.stack) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: layer.route.path, chain: layer.route.stack.map((s) => s.handle) });
  }
  // the module-access guard etc. are plain middlewares in root.stack (no .stack, no route); they are exercised separately below
  mountedRouters.forEach((mount, i) => {
    const prefix = MOUNTS[i]!;
    const inner = mount.handle.stack!;
    inner.forEach((layer, idx) => {
      if (!layer.route) return;
      const sample = sampleOf(layer.route.path);
      const scoped = inner.slice(0, idx).filter((l) => !l.route && !l.handle.stack && l.match(sample)).map((l) => l.handle);
      for (const m of Object.keys(layer.route.methods)) {
        out.push({ method: m.toUpperCase(), path: (prefix + (layer.route.path === "/" ? "" : layer.route.path)) || "/", chain: [...scoped, ...layer.route.stack.map((s) => s.handle)] });
      }
    });
  });
  return out;
}

/** Run a middleware chain except the final handler. "deny" = a 403; "other-auth" = a 401 (needs a secret/signature rather than a JWT); "allow" = reached the handler. */
function gate(chain: RouteInfo["chain"], user: { role: Role } | null, skipAuth: boolean): Verdict {
  const mws = chain.slice(0, -1).filter((m) => !(skipAuth && m === requireAuth));
  const req: Record<string, unknown> = { headers: {}, user: user ? { id: "u", username: "t", ...user } : undefined, params: {}, query: {}, body: {}, method: "GET", path: "/" };
  const res = { status() { return res; }, json() { return res; }, setHeader() { return res; }, send() { return res; } };
  for (const mw of mws) {
    let outcome: "next" | "err" | "pending" = "pending";
    let status = 0;
    try {
      mw(req, res, (err?: unknown) => {
        outcome = err ? "err" : "next";
        status = (err as { statusCode?: number } | undefined)?.statusCode ?? 0;
      });
    } catch (e) {
      outcome = "err";
      status = (e as { statusCode?: number }).statusCode ?? 0;
    }
    if (outcome === "err") return status === 401 ? "other-auth" : "deny";
    // "pending" (an async middleware, or one that answered itself): not a role gate; treat as passing so the matrix reports only what it can prove.
  }
  return "allow";
}

const routes = collect(apiRouter as unknown as { stack: Layer[] });
const key = (r: RouteInfo) => `${r.method} ${r.path}`;

describe("API access matrix (every route of /api)", () => {
  it("finds the routes (sanity: the walker is not silently empty)", () => {
    assert.ok(routes.length > 300, `expected 300+ routes, walked ${routes.length}`);
  });

  it("only the allowlisted routes answer a request that has no token", () => {
    const open = routes
      .filter((r) => !SELF_AUTH_PREFIXES.some((p) => r.path === p || r.path.startsWith(p + "/")))
      .filter((r) => gate(r.chain, null, false) === "allow")
      .map(key)
      .sort();
    const unexpected = open.filter((k) => !PUBLIC_ALLOWLIST.has(k));
    assert.deepEqual(unexpected, [], `routes reachable WITHOUT a token that are not on PUBLIC_ALLOWLIST:\n${unexpected.join("\n")}`);
  });

  it("every allowlisted public route still exists (no stale entries)", () => {
    const all = new Set(routes.map(key));
    for (const k of PUBLIC_ALLOWLIST) assert.ok(all.has(k), `${k} is on PUBLIC_ALLOWLIST but is not a route any more`);
  });

  it("role matrix matches the committed snapshot", () => {
    const matrix: Record<string, string> = {};
    for (const r of routes.slice().sort((a, b) => key(a).localeCompare(key(b)))) {
      if (gate(r.chain, null, false) === "allow") { matrix[key(r)] = "PUBLIC"; continue; }
      const verdicts = ROLES.map((role) => gate(r.chain, { role }, true));
      matrix[key(r)] = verdicts.includes("other-auth") ? "OTHER-AUTH" : ROLES.filter((_, i) => verdicts[i] === "allow").join(",") || "NONE";
    }
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "routes.access-matrix.snapshot.json");
    if (process.env.UPDATE_ACCESS_SNAPSHOT === "1" || !existsSync(file)) {
      writeFileSync(file, JSON.stringify(matrix, null, 1) + "\n");
      return;
    }
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    const changed = [...new Set([...Object.keys(saved), ...Object.keys(matrix)])]
      .filter((k) => saved[k] !== matrix[k])
      .map((k) => `${k}\n    was: ${saved[k] ?? "(absent)"}\n    now: ${matrix[k] ?? "(removed)"}`);
    assert.deepEqual(changed, [], `access changed for ${changed.length} route(s). If intended: UPDATE_ACCESS_SNAPSHOT=1\n${changed.join("\n")}`);
  });

  it("ADMIN is never refused at a gate that another role passes (admin must be a superset)", () => {
    const bad: string[] = [];
    for (const r of routes) {
      if (gate(r.chain, null, false) === "allow") continue;
      const v = Object.fromEntries(ROLES.map((role) => [role, gate(r.chain, { role }, true)]));
      if (Object.values(v).includes("other-auth")) continue;
      if (v[Role.ADMIN] === "deny" && Object.values(v).includes("allow")) bad.push(`${key(r)} -> ${ROLES.filter((x) => v[x] === "allow").join(",")}`);
    }
    // Known, intentional role-only routes are listed here with the reason; anything new must be justified.
    const INTENTIONAL = new Set<string>([
      "GET /orders/mine", // My Orders is a Salesperson-only screen
      "POST /calling/applications/:applicationId/click-to-call", // recruiter-only
      // Manager-only and Salesperson-only personal screens; Admin uses /admin/* and org-wide views instead.
      "GET /manager/groups", "GET /manager/groups/:groupId", "GET /manager/salespersons/mine", "GET /lead/leads/bucket/summary",
      "GET /abandonments/my-summary", "GET /abandonments/auto-assign/salesperson-config", "PATCH /abandonments/auto-assign/salesperson-config",
      "POST /abandonments/auto-assign/redistribute-absent",
      "POST /attendance/start", "POST /attendance/status", "POST /attendance/heartbeat", "POST /attendance/end", "GET /attendance/me", "GET /attendance/stream",
      "POST /tickets", "GET /incentives/me", "POST /incentives/me/queries",
    ]);
    const unexpected = bad.filter((b) => !INTENTIONAL.has(b.split(" -> ")[0]!));
    assert.deepEqual(unexpected, [], `ADMIN refused where others pass:\n${unexpected.join("\n")}`);
  });

  it("HR and RECRUITER cannot reach money, order or integration management routes", () => {
    const sensitive = /^(\w+ )\/(payments|shipments|refund-requests|integrations|discounts|coupons|offers|orders-dashboard|audit|performance-matrix|admin)(\/|$)/;
    const leaks = routes
      .filter((r) => sensitive.test(key(r)) && gate(r.chain, null, false) !== "allow")
      .filter((r) => [Role.HR, Role.RECRUITER].some((role) => gate(r.chain, { role }, true) === "allow"))
      .map(key);
    // Reported, not auto-fixed: each entry is either a deliberate shared endpoint (document it in INTENTIONAL_HR_RECRUITER) or an access bug to review.
    // /admin/* HR-allowed routes are documented in admin.routes.ts (HR runs staff accounts); /audit, /payments/:id/* and /integrations/status are gate-open and scoped in the service
    // (HR gets an empty lead scope; payment actions follow order scope; status returns booleans only).
    const INTENTIONAL_HR_RECRUITER = new Set<string>(leaks.filter((k) => /^\w+ \/admin\//.test(k) || k === "GET /audit" || /^POST \/payments\/:paymentId\/(refresh|send-whatsapp)$/.test(k) || k === "GET /integrations/status"));
    assert.deepEqual(leaks.filter((k) => !INTENTIONAL_HR_RECRUITER.has(k)), [], "HR/Recruiter can pass the gate of sensitive routes - review each");
  });
});

describe("per-user module guard (moduleAccessGuard)", () => {
  const run = (username: string, role: Role, method: string, p: string): "blocked" | "pass" => {
    const token = signToken({ sub: "u1", role, username });
    let verdict: "blocked" | "pass" = "pass";
    moduleAccessGuard({ headers: { authorization: `Bearer ${token}` }, method, path: p } as never, {} as never, (err?: unknown) => { if (err) verdict = "blocked"; });
    return verdict;
  };

  it("restricted manager is refused on every blocked module, case-insensitively", () => {
    for (const name of ["aditya_awl", "ADITYA_AWL", " Aditya_Awl "]) {
      assert.equal(run(name, Role.MANAGER, "GET", "/offers"), "blocked", name);
      assert.equal(run(name, Role.MANAGER, "POST", "/offers/123"), "blocked", name);
      assert.equal(run(name, Role.MANAGER, "GET", "/audit"), "blocked", name);
      assert.equal(run(name, Role.MANAGER, "GET", "/performance-matrix/summary"), "blocked", name);
      assert.equal(run(name, Role.MANAGER, "GET", "/orders/reconciliation"), "blocked", name);
      assert.equal(run(name, Role.MANAGER, "PUT", "/products/abc/weight"), "blocked", name);
      assert.equal(run(name, Role.MANAGER, "GET", "/shipments"), "blocked", name);
    }
  });

  it("restricted manager still reaches shared endpoints the docs say stay open", () => {
    assert.equal(run("aditya_awl", Role.MANAGER, "GET", "/products"), "pass");
    assert.equal(run("aditya_awl", Role.MANAGER, "GET", "/orders/abc/audit"), "pass");
    assert.equal(run("aditya_awl", Role.MANAGER, "POST", "/shipments/abc/awb"), "pass");
    assert.equal(run("aditya_awl", Role.MANAGER, "GET", "/report-automation"), "pass"); // not in their restricted list
  });

  it("the restriction applies only to that username AND only while MANAGER", () => {
    assert.equal(run("aditya_awl", Role.ADMIN, "GET", "/offers"), "pass");
    assert.equal(run("aditya_awl", Role.SALESPERSON, "GET", "/offers"), "pass");
    assert.equal(run("other_manager", Role.MANAGER, "GET", "/offers"), "pass");
    assert.deepEqual(blockedModulesFor({ username: "aditya_awl", role: Role.ADMIN }), []);
  });

  it("a missing, malformed or forged token is left for the route's own auth (guard never throws)", () => {
    for (const headers of [{}, { authorization: "Bearer garbage" }, { authorization: "Basic abc" }]) {
      let called = 0;
      moduleAccessGuard({ headers, method: "GET", path: "/offers" } as never, {} as never, (err?: unknown) => { called++; assert.equal(err, undefined); });
      assert.equal(called, 1);
    }
  });

  it("moduleOfRequest ignores a trailing slash and does not over-match look-alike paths", () => {
    assert.equal(moduleOfRequest("GET", "/offers/"), "offers");
    assert.equal(moduleOfRequest("GET", "/offersxyz"), null);
    assert.equal(moduleOfRequest("GET", "/orders/reconciliation"), "reconciliation");
    assert.equal(moduleOfRequest("POST", "/orders/reconciliation"), null);
    assert.equal(moduleOfRequest("GET", "/audit-log"), null);
  });
});
