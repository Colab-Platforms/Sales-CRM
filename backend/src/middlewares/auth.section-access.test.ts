// requireAuth + Team Lead access: what the middleware does with a telecaller's grant, with the real requireAuth/requireRole and a stand-in database (seams). The real routers are covered by section-access.db-test.ts.
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { Role } from "../../generated/prisma/enums.js";

process.env.JWT_SECRET ||= "throwaway-test-secret";
const { signToken } = await import("../lib/jwt.js");
const { requireAuth, requireRole, setUserStatusLookup, setSectionGrantsLookup } = await import("./auth.js");
const { errorHandler } = await import("./errorHandler.js");
type AuthReq = import("./auth.js").AuthRequest;

let grants: string[] = [];
let grantLookups = 0;
beforeEach(() => {
  grants = [];
  grantLookups = 0;
  setUserStatusLookup(async () => "ACTIVE");
  setSectionGrantsLookup(async () => { grantLookups++; return grants; });
});

// mounted like the real app: under /api, in a sub-router, so req.path is relative and only req.originalUrl is the full path
function app() {
  const a = express();
  const team = express.Router();
  const echo = (req: AuthReq, res: express.Response) => { res.json({ role: req.user!.role, via: req.user!.viaSection ?? null, id: req.user!.id }); };
  team.get("/analytics", requireAuth, requireRole(Role.ADMIN, Role.MANAGER), echo);
  team.post("/analytics", requireAuth, requireRole(Role.ADMIN, Role.MANAGER), echo);
  team.get("/records", requireAuth, echo); // shared: open to every role, scope decided by role
  const api = express.Router();
  api.use("/manager", team);
  api.use("/attendance", team);
  api.get("/admin/users", requireAuth, requireRole(Role.ADMIN), echo);
  a.use("/api", api);
  a.use(errorHandler);
  return a;
}

async function call(path: string, opts: { role?: Role; header?: string; method?: string } = {}) {
  const server = app().listen(0);
  try {
    const token = signToken({ sub: "00000000-0000-4000-8000-0000000000aa", role: opts.role ?? Role.SALESPERSON, username: "yash" });
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, {
      method: opts.method ?? "GET",
      headers: { Authorization: `Bearer ${token}`, ...(opts.header ? { "X-Access-Section": opts.header } : {}) },
    });
    return { status: res.status, body: res.status === 200 ? ((await res.json()) as { role: string; via: string | null }) : null };
  } finally {
    server.close();
  }
}

describe("requireAuth with Team Lead access", () => {
  it("a telecaller with the Reports grant, naming it, reaches the Reports endpoint - evaluated as ADMIN for that request, and told which section did it", async () => {
    grants = ["reports"];
    const r = await call("/manager/analytics?from=2026-01-01", { header: "reports" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body && { role: r.body.role, via: r.body.via }, { role: "ADMIN", via: "reports" });
  });

  it("without the grant the same call is the plain telecaller's: refused by the route's own role gate", async () => {
    assert.equal((await call("/manager/analytics", { header: "reports" })).status, 403);
    assert.equal((await call("/manager/analytics")).status, 403);
  });

  it("a grant for another section does not open this one", async () => {
    grants = ["attendance"];
    assert.equal((await call("/manager/analytics", { header: "reports" })).status, 403);
    assert.equal((await call("/manager/analytics", { header: "attendance" })).status, 403);
  });

  it("no header = no widening and no extra database lookup (a telecaller's own pages are unchanged)", async () => {
    grants = ["attendance", "reports"];
    const r = await call("/attendance/records");
    assert.equal(r.status, 200);
    assert.equal(r.body?.role, "SALESPERSON");
    assert.equal(r.body?.via, null);
    assert.equal(grantLookups, 0);
  });

  it("a shared endpoint is widened only when the page names the section", async () => {
    grants = ["attendance"];
    assert.equal((await call("/attendance/records", { header: "attendance" })).body?.role, "ADMIN");
    assert.equal((await call("/attendance/records", { header: "reports" })).body?.role, "SALESPERSON");
  });

  it("writes are never widened, even on a granted endpoint", async () => {
    grants = ["reports"];
    assert.equal((await call("/manager/analytics", { header: "reports", method: "POST" })).status, 403);
  });

  it("the Admin surface stays closed with every section granted", async () => {
    grants = ["dashboard", "reports", "attendance", "attendance-calendar", "orders-dashboard", "performance-matrix"];
    assert.equal((await call("/admin/users", { header: "dashboard,reports,attendance" })).status, 403);
  });

  it("other roles ignore the header entirely (an Admin stays an Admin, a Manager a Manager, and no lookup happens)", async () => {
    grants = ["reports"];
    const admin = await call("/manager/analytics", { role: Role.ADMIN, header: "reports" });
    assert.deepEqual(admin.body && { role: admin.body.role, via: admin.body.via }, { role: "ADMIN", via: null });
    assert.equal((await call("/manager/analytics", { role: Role.MANAGER, header: "reports" })).body?.role, "MANAGER");
    assert.equal((await call("/manager/analytics", { role: Role.HR, header: "reports" })).status, 403);
    assert.equal(grantLookups, 0);
  });

  it("revoking takes effect on the very next request (the grant is read live, not carried in the token)", async () => {
    grants = ["reports"];
    assert.equal((await call("/manager/analytics", { header: "reports" })).status, 200);
    grants = [];
    assert.equal((await call("/manager/analytics", { header: "reports" })).status, 403);
  });
});
