/* eslint-disable @typescript-eslint/no-explicit-any */
// Lead workflows in the demo: create, edit, follow-ups, assign, delete and simulated calls - role-gated, validated, and confined to the session's own data.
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
  return { base, call, t, close: () => server.close() };
}

describe("lead workflows", () => {
  it("create, validate, edit and follow-up: a Telecaller's new lead is theirs; a call back needs a time", async () => {
    const { call, t, close } = await boot();
    try {
      assert.equal((await call("POST", "/demo/lead/leads", t.SALESPERSON, { lastName: "NoFirst" })).status, 400);
      assert.equal((await call("POST", "/demo/lead/leads", t.SALESPERSON, { firstName: "Bad", mobile: "12" })).status, 400);
      const made = await call("POST", "/demo/lead/leads", t.SALESPERSON, { firstName: "Nova", lastName: "Sample", mobile: "+910000077001", requirement: "Asked about tea" });
      assert.equal(made.status, 201);
      assert.equal(made.body.data.owner.name, "Priya Demo");
      assert.equal((await call("POST", "/demo/lead/leads", t.SALESPERSON, { firstName: "Dup", mobile: "+910000077001" })).status, 409);
      const id = made.body.data.id as string;
      assert.equal((await call("PATCH", `/demo/lead/leads/${id}`, t.SALESPERSON, { workingStatus: "CALL_BACK" })).status, 400, "a call back needs a time");
      const when = new Date(Date.now() + 3_600_000).toISOString();
      const edited = await call("PATCH", `/demo/lead/leads/${id}`, t.SALESPERSON, { workingStatus: "CALL_BACK", followUpAt: when, note: "Call after lunch", email: "nova@example.com" });
      assert.equal(edited.body.data.workingStatus, "CALL_BACK");
      assert.equal(edited.body.data.tasks.length, 1);
      assert.ok(((await call("GET", "/demo/tasks/follow-ups", t.SALESPERSON)).body.data as any[]).some((x) => x.lead.id === id));
      const line = (await call("GET", `/demo/customers/${id}/timeline`, t.SALESPERSON)).body.data.entries as any[];
      assert.ok(line.some((e) => e.description === "Call after lunch"));
      assert.equal((await call("GET", "/demo/lead/leads", t.HR)).status, 403);
    } finally {
      close();
    }
  });

  it("assign and delete follow the real gates: Admin assigns to managers, a Manager to the own team, only Admin deletes", async () => {
    const { call, t, close } = await boot();
    try {
      const unassigned = ((await call("GET", "/demo/lead/leads?assignment=UNASSIGNED&limit=100", t.ADMIN)).body.data.data as any[]).filter((l) => l.orderCount === 0).slice(0, 5).map((l) => l.id);
      assert.ok(unassigned.length >= 3);
      const managers = (await call("GET", "/demo/admin/managers", t.ADMIN)).body.data as any[];
      assert.equal((await call("POST", "/demo/lead/leads/bulk/assign-manager", t.MANAGER, { leadIds: unassigned, method: "MANUAL", managerId: managers[0].id })).status, 403);
      assert.equal((await call("POST", "/demo/lead/leads/bulk/assign-manager", t.ADMIN, { leadIds: unassigned, method: "MANUAL", managerId: managers[0].id })).body.data.assignedCount, unassigned.length);
      const mgrLeads = (await call("GET", "/demo/lead/leads?assignment=ASSIGNED_TO_MANAGER&limit=100", t.MANAGER)).body.data.data as any[];
      assert.ok(unassigned.every((id) => mgrLeads.some((l) => l.id === id)), "the manager now sees them");
      const team = (await call("GET", "/demo/manager/salespersons/mine", t.MANAGER)).body.data as any[];
      assert.equal((await call("POST", "/demo/lead/leads/bulk/assign-salesperson", t.MANAGER, { leadIds: unassigned, method: "ROUND_ROBIN", salespersonIds: team.map((x) => x.id) })).body.data.assignedCount, unassigned.length);
      const all = (await call("GET", "/demo/admin/salespersons", t.ADMIN)).body.data as any[];
      const outsider = all.find((u) => !team.some((x) => x.id === u.id));
      assert.equal((await call("POST", "/demo/lead/leads/bulk/assign-salesperson", t.MANAGER, { leadIds: unassigned, method: "MANUAL", salespersonId: outsider.id })).status, 400, "not in the manager's team");
      assert.equal((await call("POST", "/demo/lead/leads/bulk/update-status", t.ADMIN, { leadIds: unassigned, workingStatus: "INTERESTED" })).body.data.updatedCount, unassigned.length);
      assert.equal((await call("DELETE", `/demo/lead/leads/${unassigned[0]}`, t.MANAGER)).status, 403);
      assert.equal((await call("DELETE", `/demo/lead/leads/${unassigned[0]}`, t.ADMIN)).status, 200);
      assert.equal((await call("GET", `/demo/lead/leads/${unassigned[0]}`, t.ADMIN)).status, 404);
      const withOrder = (await call("GET", "/demo/orders/live?first=1", t.ADMIN)).body.data.items[0].customer.leadId as string;
      assert.equal((await call("DELETE", `/demo/lead/leads/${withOrder}`, t.ADMIN)).status, 409, "a lead with orders is kept");
      const preview = (await call("POST", "/demo/lead/leads/bulk/delete/preview", t.ADMIN, { leadIds: [withOrder, unassigned[1]] })).body.data;
      assert.deepEqual([preview.matched, preview.deletable, preview.skippedWithOrders], [2, 1, 1]);
      assert.equal((await call("POST", "/demo/lead/leads/bulk/delete", t.ADMIN, { leadIds: [unassigned[1]] })).status, 400, "needs confirmation");
      assert.equal((await call("POST", "/demo/lead/leads/bulk/delete", t.ADMIN, { leadIds: [unassigned[1]], confirm: true })).body.data.deleted, 1);
    } finally {
      close();
    }
  });

  it("calls are simulated: connected, no answer, busy and failed; the outcome updates the lead", async () => {
    const { call, t, close } = await boot();
    try {
      const nums = (await call("GET", "/demo/calling/virtual-numbers", t.SALESPERSON)).body.data as any[];
      assert.ok(nums.length >= 1);
      const seen: string[] = [];
      for (const digit of [1, 7, 8, 9]) {
        const made = await call("POST", "/demo/lead/leads", t.SALESPERSON, { firstName: `Call${digit}`, mobile: `+91000007700${digit}` });
        const id = made.body.data.id as string;
        assert.equal((await call("POST", `/demo/calling/leads/${id}/click-to-call`, t.SALESPERSON, { virtualNumberId: "nope" })).status, 400);
        const r = await call("POST", `/demo/calling/leads/${id}/click-to-call`, t.SALESPERSON, { virtualNumberId: nums[0].id });
        assert.equal(r.status, 201);
        seen.push(r.body.data.status);
        if (digit === 1) {
          const calls = (await call("GET", `/demo/calling/leads/${id}/calls`, t.SALESPERSON)).body.data as any[];
          assert.equal(calls[0].provider, "demo");
          const outcomes = (await call("GET", "/demo/calling/call-outcomes", t.SALESPERSON)).body.data as any[];
          const interested = outcomes.find((o) => o.code === "INTERESTED");
          assert.equal((await call("PATCH", `/demo/calling/calls/${calls[0].id}/outcome`, t.SALESPERSON, { outcomeId: interested.id, notes: "Wants two packs" })).status, 200);
          assert.equal((await call("GET", `/demo/lead/leads/${id}`, t.SALESPERSON)).body.data.workingStatus, "INTERESTED");
          const later = outcomes.find((o) => o.code === "CALL_BACK");
          assert.equal((await call("PATCH", `/demo/calling/calls/${calls[0].id}/outcome`, t.SALESPERSON, { outcomeId: later.id })).status, 400, "a call back needs a time");
        }
      }
      assert.deepEqual(seen, ["COMPLETED", "NO_ANSWER", "BUSY", "FAILED"]);
      assert.equal((await call("POST", "/demo/calling/leads/x/click-to-call", t.HR, {})).status, 403);
    } finally {
      close();
    }
  });
});

describe("lead download", () => {
  it("gives every lead the filters match (not one page of them) as CSV and Excel, within the role", async () => {
    const { base, call, t, close } = await boot();
    try {
      const download = (role: string, qs: string) => fetch(`${base}/demo/lead/leads/export?${qs}`, { headers: { authorization: `Bearer ${t[role]}` } });
      for (const role of ["ADMIN", "MANAGER", "SALESPERSON"]) {
        const { total } = (await call("GET", "/demo/lead/leads?workingStatus=INTERESTED&limit=1", t[role])).body.data.pagination;
        const csv = await download(role, "format=csv&workingStatus=INTERESTED");
        assert.equal(csv.status, 200);
        const lines = (await csv.text()).split("\n");
        assert.equal(lines.length - 1, total, role);
        assert.equal(lines[0]!.includes("Manager"), role !== "SALESPERSON");
        const xlsx = await download(role, "format=xlsx&workingStatus=INTERESTED");
        assert.equal(xlsx.headers.get("x-export-rows"), String(total));
      }
      const ticked = ((await call("GET", "/demo/lead/leads?limit=5", t.SALESPERSON)).body.data.data as any[]).slice(0, 2);
      const some = await fetch(`${base}/demo/lead/leads/export`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${t.SALESPERSON}` }, body: JSON.stringify({ format: "csv", leadIds: ticked.map((l) => l.id) }) });
      assert.equal(some.status, 200);
      const text = await some.text();
      assert.equal(text.split("\n").length, 3, "the headings and the two ticked leads");
      assert.ok(ticked.every((l) => text.includes(l.leadNumber)));
      assert.equal((await download("HR", "format=csv")).status, 403);
      assert.equal((await download("ADMIN", "format=pdf")).status, 400);
    } finally {
      close();
    }
  });
});
