/* eslint-disable @typescript-eslint/no-explicit-any */
// Orders, payments, refunds, reconciliation, shipping and audit in the demo: simulated, role-gated, scoped, and confined to the session's own data.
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
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const start = (await call("POST", "/demo/session")).body.data;
  const t: Record<string, string> = {};
  for (const role of ["ADMIN", "MANAGER", "HR", "SALESPERSON"]) t[role] = (await call("POST", "/demo/session/role", start.accessToken, { role })).body.data.accessToken;
  return { call, t, close: () => server.close() };
}

describe("money, shipping and audit workflows (simulated)", () => {
  it("reconciliation: Admin and Manager only, totals add up, filters and paging work", async () => {
    const { call, t, close } = await boot();
    try {
      for (const role of ["HR", "SALESPERSON"]) assert.equal((await call("GET", "/demo/orders/reconciliation", t[role])).status, 403, role);
      const all = (await call("GET", "/demo/orders/reconciliation?page=1&pageSize=10", t.ADMIN)).body.data;
      assert.equal(all.items.length, 10);
      assert.ok(all.summary.orderCount > 10);
      const cod = (await call("GET", "/demo/orders/reconciliation?paymentMode=COD&pageSize=200", t.ADMIN)).body.data;
      assert.ok(cod.items.every((r: any) => r.paymentMode === "COD") && cod.summary.codOrderCount === cod.summary.orderCount);
      const mgr = (await call("GET", "/demo/orders/reconciliation?pageSize=200", t.MANAGER)).body.data;
      assert.ok(mgr.summary.orderCount < all.summary.orderCount, "the manager sees only the team's orders");
    } finally {
      close();
    }
  });

  it("refunds: request, approve, execute (success and a simulated decline), reject, with the real rules", async () => {
    const { call, t, close } = await boot();
    try {
      assert.equal((await call("GET", "/demo/refund-requests", t.SALESPERSON)).status, 403);
      const queue = (await call("GET", "/demo/refund-requests?status=ALL&pageSize=100", t.ADMIN)).body.data.items as any[];
      assert.ok(queue.length >= 5);
      const pending = queue.filter((r) => r.status === "PENDING");
      assert.equal((await call("GET", "/demo/refund-requests/pending-count", t.ADMIN)).body.data.count, pending.length);
      assert.equal((await call("POST", `/demo/refund-requests/${pending[0].id}/reject`, t.ADMIN, {})).status, 400, "a rejection needs a reason");
      assert.equal((await call("POST", `/demo/refund-requests/${pending[0].id}/reject`, t.ADMIN, { note: "Outside the window" })).body.data.status, "REJECTED");
      assert.equal((await call("POST", `/demo/refund-requests/${pending[0].id}/reject`, t.ADMIN, { note: "again" })).status, 409, "already decided");
      const approved = (await call("POST", `/demo/refund-requests/${pending[1].id}/approve`, t.ADMIN, {})).body.data;
      assert.equal(approved.status, "APPROVED");
      assert.equal((await call("POST", `/demo/refund-requests/${pending[1].id}/approve`, t.ADMIN, {})).status, 409);
      const run = (await call("POST", `/demo/refund-requests/${pending[1].id}/execute`, t.ADMIN)).body.data;
      assert.ok(["PROCESSING", "FAILED"].includes(run.executionStatus));
      if (run.executionStatus === "PROCESSING") assert.equal((await call("POST", `/demo/refund-requests/${pending[1].id}/refresh-execution`, t.ADMIN)).body.data.executionStatus, "COMPLETED");
      else assert.match(run.failureReason, /Simulated/);
      assert.equal((await call("POST", `/demo/refund-requests/${queue.find((r) => r.status === "REJECTED").id}/execute`, t.ADMIN)).status, 409, "only an approved request can be refunded");
      // a new request on a telecaller's own order
      const mine = (await call("GET", "/demo/orders/live?first=50", t.SALESPERSON)).body.data.items[0];
      const detail = (await call("GET", `/demo/orders/${mine.id}`, t.SALESPERSON)).body.data;
      assert.equal((await call("POST", `/demo/orders/${mine.id}/refund-requests`, t.SALESPERSON, { paymentId: detail.payments[0].id, amount: "999999", reason: "x" })).status, 400, "cannot exceed the order");
      assert.equal((await call("POST", `/demo/orders/${mine.id}/refund-requests`, t.SALESPERSON, { paymentId: detail.payments[0].id, amount: "100", reason: "Customer asked" })).status, 201);
    } finally {
      close();
    }
  });

  it("orders: cancel, revert, mark paid, payment link and a simulated WhatsApp send - only on in-scope orders, audited", async () => {
    const { call, t, close } = await boot();
    try {
      const rows = (await call("GET", "/demo/orders/live?first=100&status=CONFIRMED&paymentStatus=PENDING", t.SALESPERSON)).body.data.items as any[];
      const o = rows[0];
      const link = await call("POST", `/demo/orders/${o.id}/payment-links`, t.SALESPERSON);
      assert.equal(link.status, 201);
      assert.match(link.body.data.paymentUrl, /example\.invalid/, "never a real payment URL");
      const send = (await call("POST", `/demo/payments/${link.body.data.paymentId}/send-whatsapp`, t.SALESPERSON, {})).body.data;
      assert.ok(send.sent === true || /Simulated/.test(send.reason));
      assert.equal((await call("POST", `/demo/orders/${o.id}/mark-paid`, t.SALESPERSON, {})).status, 400);
      assert.equal((await call("POST", `/demo/orders/${o.id}/mark-paid`, t.SALESPERSON, { reason: "Checked UPI app" })).body.data.alreadyPaid, false);
      assert.equal((await call("POST", `/demo/orders/${o.id}/cancel`, t.SALESPERSON, { reason: "Duplicate" })).body.data.order.status, "CANCELLED");
      assert.equal((await call("POST", `/demo/orders/${o.id}/revert-cancel`, t.SALESPERSON)).body.data.restoredStatus, "CONFIRMED");
      const audit = (await call("GET", `/demo/audit?orderId=${o.id}`, t.SALESPERSON)).body.data.items as any[];
      assert.ok(audit.some((a) => a.type === "ORDER_CANCELLED") && audit.some((a) => a.type === "PAYMENT_LINK_CREATED"));
      // another telecaller's orders are out of scope: not found, nothing happens
      const admin = (await call("GET", "/demo/orders/live?first=100", t.ADMIN)).body.data.items as any[];
      const mineAll = (await call("GET", "/demo/orders/live?first=100", t.SALESPERSON)).body.data.items as any[];
      const foreign = admin.find((x) => x.salesperson && !mineAll.some((r) => r.id === x.id));
      assert.equal((await call("POST", `/demo/orders/${foreign.id}/cancel`, t.SALESPERSON)).status, 404);
      assert.equal((await call("GET", "/demo/audit", t.HR)).status, 403);
    } finally {
      close();
    }
  });

  it("shipping: create, courier, AWB, pickup, label, tracking - with simulated failures - for Admin and Manager only", async () => {
    const { call, t, close } = await boot();
    try {
      for (const role of ["HR", "SALESPERSON"]) assert.equal((await call("GET", "/demo/shipments", t[role])).status, 403, role);
      const list = (await call("GET", "/demo/shipments?pageSize=200", t.ADMIN)).body.data;
      assert.ok(list.items.length > 5 && list.summary.total >= list.items.length);
      const fresh = list.items.find((s: any) => s.status === "CREATED");
      if (fresh) {
        assert.equal((await call("POST", `/demo/shipments/${fresh.id}/pickup`, t.ADMIN)).status, 409, "pickup needs an AWB first");
        assert.equal((await call("POST", `/demo/shipments/${fresh.id}/assign-awb`, t.ADMIN, { courierId: 3 })).status, 422, "simulated courier failure");
        assert.equal((await call("POST", `/demo/shipments/${fresh.id}/assign-awb`, t.ADMIN, { courierId: 1 })).body.data.awb.startsWith("DEMOAWB"), true);
        assert.equal((await call("POST", `/demo/shipments/${fresh.id}/pickup`, t.ADMIN)).status, 200);
        assert.match((await call("POST", `/demo/shipments/${fresh.id}/label`, t.ADMIN)).body.data.labelUrl, /example\.invalid/);
      }
      const one = (await call("GET", `/demo/shipments/${list.items[0].id}`, t.ADMIN)).body.data;
      assert.match(String(one.trackingUrl ?? "https://x.example.invalid"), /example\.invalid/);
      assert.equal((await call("POST", `/demo/shipments/${list.items[0].id}/refresh-tracking`, t.ADMIN)).status, 200);
      const ready = (await call("GET", "/demo/orders/live?first=100&status=CONFIRMED", t.ADMIN)).body.data.items[0];
      assert.equal((await call("POST", `/demo/orders/${ready.id}/shipments`, t.ADMIN, { weight: 25, length: 10, breadth: 10, height: 10 })).status, 422, "simulated courier weight limit");
      const made = await call("POST", `/demo/orders/${ready.id}/shipments`, t.ADMIN, { weight: 0.5, length: 10, breadth: 10, height: 10 });
      assert.ok([201, 409].includes(made.status));
    } finally {
      close();
    }
  });
});
