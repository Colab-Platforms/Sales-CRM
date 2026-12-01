/* eslint-disable @typescript-eslint/no-explicit-any */
// The four demo roles (Admin, Manager, HR, Telecaller): role gates mirror the real routes, and every workflow reads/writes only the session's own demo data.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";

process.env.JWT_SECRET = "throwaway-test-secret-for-demo";
const { createDemoRouter } = await import("./demo.routes.js");
const { clearDemoSessions } = await import("./demo.session.js");

async function boot() {
  clearDemoSessions();
  const app = express();
  app.use(express.json());
  app.use("/api/demo", createDemoRouter({ DEMO_MODE_ENABLED: "true" }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const ct = res.headers.get("content-type") ?? "";
    return { status: res.status, body: (ct.includes("json") ? await res.json() : null) as any, type: ct, bytes: ct.includes("json") ? 0 : (await res.arrayBuffer()).byteLength };
  };
  const start = (await call("POST", "/demo/session")).body.data;
  const t: Record<string, string> = {};
  for (const role of ["ADMIN", "MANAGER", "HR", "SALESPERSON"]) t[role] = (await call("POST", "/demo/session/role", start.accessToken, { role })).body.data.accessToken;
  return { call, t, start: start.accessToken as string, close: () => server.close() };
}

describe("the four demo roles", () => {
  it("HR is a fourth persona: staff, teams and recruitment yes; leads, orders, reports and coupons no", async () => {
    const { call, t, close } = await boot();
    try {
      assert.equal((await call("GET", "/demo/auth/me", t.HR)).body.data.role, "HR");
      for (const p of ["/demo/admin/salespersons", "/demo/admin/managers", "/demo/admin/recruiters", "/demo/admin/groups", "/demo/recruitment/jobs", "/demo/recruitment/applications", "/demo/recruitment/distribution"]) assert.equal((await call("GET", p, t.HR)).status, 200, p);
      assert.equal((await call("GET", "/demo/admin/hr", t.HR)).status, 403, "only Admin lists HR users");
      assert.equal((await call("GET", "/demo/admin/admins", t.HR)).status, 403);
      assert.equal((await call("GET", "/demo/lead/leads", t.HR)).status, 403, "the real lead routes refuse HR");
      assert.equal((await call("GET", "/demo/orders/live", t.HR)).body.data.items.length, 0);
      assert.equal((await call("GET", "/demo/manager/analytics?from=2026-01-01&to=2026-12-31", t.HR)).status, 403);
      assert.equal((await call("GET", "/demo/coupons", t.HR)).status, 403);
    } finally {
      close();
    }
  });

  it("role gates match the real routes", async () => {
    const { call, t, close } = await boot();
    try {
      const code = async (role: string, method: string, path: string, body?: unknown) => (await call(method, path, t[role], body)).status;
      assert.deepEqual([await code("MANAGER", "GET", "/demo/coupons"), await code("SALESPERSON", "GET", "/demo/coupons"), await code("ADMIN", "GET", "/demo/coupons")], [403, 403, 200]);
      assert.deepEqual([await code("MANAGER", "GET", "/demo/integrations/sources"), await code("ADMIN", "GET", "/demo/integrations/sources")], [403, 200]);
      assert.deepEqual([await code("MANAGER", "GET", "/demo/admin/groups"), await code("HR", "GET", "/demo/admin/groups"), await code("ADMIN", "GET", "/demo/admin/groups")], [403, 200, 200]);
      assert.deepEqual([await code("SALESPERSON", "GET", "/demo/calling/virtual-numbers/all"), await code("MANAGER", "GET", "/demo/calling/virtual-numbers/all")], [403, 200]);
      assert.deepEqual([await code("MANAGER", "POST", "/demo/tickets", { subject: "s", description: "d" }), await code("SALESPERSON", "POST", "/demo/tickets", { subject: "s", description: "d" })], [403, 201]);
      assert.deepEqual([await code("HR", "GET", "/demo/tickets"), await code("MANAGER", "GET", "/demo/tickets")], [403, 200]);
      assert.deepEqual([await code("SALESPERSON", "POST", "/demo/segments", { name: "x" }), await code("ADMIN", "POST", "/demo/segments", { name: "Winter" })], [403, 201]);
    } finally {
      close();
    }
  });

  it("CRUD works on demo data only, validates like the real forms, and a second session sees none of it", async () => {
    const { call, t, close } = await boot();
    try {
      const create = await call("POST", "/demo/admin/salespersons", t.HR, { name: "New Caller", username: "demo.new.caller", password: "secret1", phone: "+910000099999" });
      assert.equal(create.status, 201);
      assert.equal(JSON.stringify(create.body).includes("secret1"), false, "the password is never stored or echoed");
      assert.equal((await call("POST", "/demo/admin/salespersons", t.HR, { name: "Dup", username: "demo.new.caller", password: "secret1" })).status, 409);
      assert.equal((await call("POST", "/demo/admin/salespersons", t.HR, { name: "x", username: "y", password: "1" })).status, 400);
      const id = create.body.data.id as string;
      assert.equal((await call("PATCH", "/demo/admin/salespersons/" + id, t.HR, { status: "INACTIVE" })).body.data.status, "INACTIVE");
      const groups = (await call("GET", "/demo/admin/groups", t.HR)).body.data as { id: string; members: unknown[] }[];
      const added = await call("POST", `/demo/admin/groups/${groups[0]!.id}/members/existing`, t.HR, { userId: id });
      assert.equal(added.body.data.members.length, groups[0]!.members.length + 1);
      const job = await call("POST", "/demo/recruitment/jobs", t.HR, { title: "QA Tester (Sample)" });
      assert.equal(job.status, 201);
      assert.equal((await call("POST", "/demo/recruitment/applications", t.HR, { jobId: job.body.data.id, name: "Test Person", mobile: "+910000088888" })).status, 201);
      assert.equal((await call("POST", "/demo/recruitment/applications", t.HR, { jobId: job.body.data.id, name: "Test Person", mobile: "+910000088888" })).status, 409);
      const coupon = await call("POST", "/demo/coupons", t.ADMIN, { code: "demo50", discountType: "PERCENT", discountValue: "50", eligibility: "ALL", minOrderValue: null, maxDiscount: null });
      assert.equal(coupon.body.data.code, "DEMO50");
      assert.equal((await call("POST", "/demo/coupons", t.ADMIN, { code: "DEMO50", discountType: "PERCENT", discountValue: "50", eligibility: "ALL" })).status, 409);
      assert.equal((await call("POST", "/demo/coupons", t.ADMIN, { code: "BADONE", discountType: "PERCENT", discountValue: "500", eligibility: "ALL" })).status, 400);
      assert.equal((await call("DELETE", "/demo/coupons/" + coupon.body.data.id, t.ADMIN)).body.data.deleted, "hard");
      const ticket = await call("POST", "/demo/tickets", t.SALESPERSON, { category: "OTHER", priority: "LOW", subject: "Sample", description: "Sample ticket" });
      await call("POST", `/demo/tickets/${ticket.body.data.id}/comments`, t.SALESPERSON, { body: "Any update?" });
      assert.equal((await call("PATCH", `/demo/tickets/${ticket.body.data.id}/status`, t.ADMIN, { status: "RESOLVED" })).body.data.status, "RESOLVED");
      assert.equal((await call("GET", `/demo/tickets/${ticket.body.data.id}`, t.SALESPERSON)).body.data.comments.length, 1);
      const other = (await call("POST", "/demo/session")).body.data.accessToken as string;
      assert.equal(((await call("GET", "/demo/admin/salespersons", other)).body.data as { username: string }[]).some((u) => u.username === "demo.new.caller"), false);
      assert.equal(((await call("GET", "/demo/recruitment/jobs", other)).body.data as { title: string }[]).some((j) => j.title.startsWith("QA Tester")), false);
    } finally {
      close();
    }
  });
});
