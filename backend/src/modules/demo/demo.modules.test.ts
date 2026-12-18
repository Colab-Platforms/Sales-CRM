/* eslint-disable @typescript-eslint/no-explicit-any */
// The remaining demo modules: Orders Dashboard, order creation, Customer 360, lead import, attendance, abandoned leads and recordings, performance matrix, incentives,
// WhatsApp (inbox, templates, campaigns, automations, config) and report automation. Role gates mirror the real routes; every integration is simulated.
import { after, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import ExcelJS from "exceljs";

// A FIXED clock. The demo world (attendance, orders, the incentive months) is generated relative to "now", and these tests name concrete months and dates (2026-10, a "future" range from 2026-12-30), so they
// passed only while the real date was close to when they were written. Only Date is frozen (timers still run); nothing about the rules under test changes.
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T06:30:00Z") });
after(() => mock.timers.reset());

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
    const type = res.headers.get("content-type") ?? "";
    return { status: res.status, body: (type.includes("json") ? await res.json() : null) as any, type, headers: res.headers, buf: type.includes("json") ? null : Buffer.from(await res.arrayBuffer()) };
  };
  const upload = async (path: string, token: string, name: string, data: Buffer | string) => {
    const form = new FormData();
    form.append("file", new Blob([data as never]), name);
    const res = await fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, body: (await res.json()) as any };
  };
  const start = (await call("POST", "/demo/session")).body.data;
  const t: Record<string, string> = {};
  for (const role of ["ADMIN", "MANAGER", "HR", "SALESPERSON"]) t[role] = (await call("POST", "/demo/session/role", start.accessToken, { role })).body.data.accessToken;
  return { call, upload, t, close: () => server.close() };
}

describe("Orders Dashboard and order creation", () => {
  it("the dashboard is Admin/Manager only; cards, details, chart, telecaller, abandoned and Excel exports agree", async () => {
    const { call, t, close } = await boot();
    try {
      for (const role of ["HR", "SALESPERSON"]) assert.equal((await call("GET", "/demo/orders-dashboard?range=last_30_days", t[role])).status, 403, role);
      const d = (await call("GET", "/demo/orders-dashboard?range=last_30_days&scope=WEBSITE&metric=TOTAL&pageSize=100", t.ADMIN)).body.data;
      assert.ok(d.summary.totalOrders > 10);
      assert.equal(d.details.pagination.totalItems, d.summary.totalOrders);
      const cod = (await call("GET", "/demo/orders-dashboard?range=last_30_days&metric=COD&pageSize=100", t.ADMIN)).body.data;
      assert.equal(cod.details.pagination.totalItems, d.summary.cod);
      assert.equal((await call("GET", "/demo/orders-dashboard?range=custom&from=2026-12-30&to=2027-01-02", t.ADMIN)).status, 400, "a future range is refused");
      const chart = (await call("GET", "/demo/orders-dashboard/chart?range=last_30_days&interval=weekly", t.ADMIN)).body.data;
      assert.equal(chart.totals.orders, d.summary.totalOrders);
      const tele = (await call("GET", "/demo/orders-dashboard/telecaller?range=last_30_days", t.MANAGER)).body.data;
      assert.ok(tele.summary.totalOrders >= 0 && tele.salespeople.length === 4);
      const ab = (await call("GET", "/demo/orders-dashboard/abandoned?range=last_30_days&metric=TOTAL", t.ADMIN)).body.data;
      assert.equal(ab.details.pagination.totalItems, ab.summary.detected);
      const file = await call("GET", "/demo/orders-dashboard/export?range=last_30_days&metric=TOTAL", t.ADMIN);
      assert.match(file.type, /spreadsheetml/);
      assert.equal(file.headers.get("x-export-rows"), String(d.summary.totalOrders));
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(file.buf as never);
      assert.equal(wb.getWorksheet("Orders")!.rowCount, d.summary.totalOrders + 1);
      assert.ok(wb.getWorksheet("Summary"));
    } finally {
      close();
    }
  });

  it("creating an order validates like the real form, applies coupons on the server, collapses retries and double submits, and simulates payment and WhatsApp", async () => {
    const { call, t, close } = await boot();
    try {
      const leads = (await call("GET", "/demo/lead/leads?limit=50", t.SALESPERSON)).body.data.data as any[];
      const lead = leads.find((l) => !l.mobile.endsWith("7"))!;
      const products = (await call("GET", "/demo/products?pageSize=10", t.SALESPERSON)).body.data.items as any[];
      const addr = { name: "Test Buyer", line1: "1 Demo Road", city: "Pune", state: "Maharashtra", pincode: "411001", phone: lead.mobile };
      const base = { leadId: lead.id, items: [{ productId: products[0].id, quantity: 2, unitPrice: "699.00" }], paymentMethod: "COD", shippingAddress: addr, parcelWeightKg: 0.8, idempotencyKey: "k-1" };
      assert.equal((await call("POST", "/demo/orders", t.HR, base)).status, 403, "HR cannot create orders");
      assert.equal((await call("POST", "/demo/orders", t.SALESPERSON, { ...base, items: [] })).status, 400);
      assert.equal((await call("POST", "/demo/orders", t.SALESPERSON, { ...base, parcelWeightKg: 0 })).status, 400, "the parcel weight is required");
      assert.equal((await call("POST", "/demo/orders", t.SALESPERSON, { ...base, shippingAddress: { ...addr, pincode: "560099" } })).status, 422, "an unserviceable pincode blocks the order");
      assert.equal((await call("POST", "/demo/orders", t.SALESPERSON, { ...base, discount: { couponCode: "NOPE" } })).status, 400);
      assert.equal((await call("POST", "/demo/orders", t.SALESPERSON, { ...base, expectedTotal: "1.00" })).status, 409, "a total that disagrees is refused");
      const made = await call("POST", "/demo/orders", t.SALESPERSON, { ...base, discount: { couponCode: "DEMO10" }, expectedTotal: "1258.20" });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      assert.equal(made.body.data.order.totalAmount, "1258.20", "10% of 1398 is taken off by the server");
      assert.match(made.body.message, /nothing was sent/i);
      assert.deepEqual([made.body.data.whatsapp.sent, made.body.data.whatsapp.templateName], [true, "demo_order_confirmation"]);
      // the Orders list download: Admin/Manager only, ticked rows or every match
      assert.equal((await call("POST", "/demo/orders/live/export", t.SALESPERSON, { filters: {} })).status, 403);
      const picked = await call("POST", "/demo/orders/live/export", t.ADMIN, { ids: [made.body.data.order.id] });
      assert.equal(picked.headers.get("x-export-rows"), "1");
      const every = await call("POST", "/demo/orders/live/export", t.ADMIN, { filters: {} });
      assert.equal(every.headers.get("x-export-rows"), String((await call("GET", "/demo/orders/live/count", t.ADMIN)).body.data.total));
      assert.equal((await call("POST", "/demo/orders/live/export", t.ADMIN, {})).status, 400);
      const again = await call("POST", "/demo/orders", t.SALESPERSON, { ...base, discount: { couponCode: "DEMO10" } });
      assert.equal(again.body.data.order.id, made.body.data.order.id, "a retry with the same key returns the same order");
      const dupe = await call("POST", "/demo/orders", t.SALESPERSON, { ...base, idempotencyKey: "k-2", discount: { couponCode: "DEMO10" } });
      assert.equal(dupe.status, 409);
      assert.equal(dupe.body.data.code, "POSSIBLE_DUPLICATE_ORDER");
      assert.equal((await call("POST", "/demo/orders", t.SALESPERSON, { ...base, idempotencyKey: "k-3", discount: { couponCode: "DEMO10" }, acknowledgeDuplicate: true })).status, 201);
      const prepaid = await call("POST", "/demo/orders", t.SALESPERSON, { ...base, idempotencyKey: "k-4", paymentMethod: "UPI", items: [{ itemType: "CUSTOM", customName: "Gift wrap", quantity: 1, unitPrice: "50.00" }], sendPaymentLinkViaWhatsApp: true, whatsappTemplateId: "x" });
      assert.equal(prepaid.status, 201);
      assert.equal(prepaid.body.data.order.status, "PENDING_PAYMENT");
      assert.match(prepaid.body.data.paymentLink.paymentUrl, /example\.invalid/);
      assert.equal(prepaid.body.data.whatsapp.sent, true);
      const failing = leads.find((l) => l.mobile.endsWith("7"));
      if (failing) assert.equal((await call("POST", "/demo/orders", t.SALESPERSON, { ...base, leadId: failing.id, idempotencyKey: "k-5", paymentMethod: "UPI", sendPaymentLinkViaWhatsApp: true })).body.data.whatsapp.sent, false);
      const detail = (await call("GET", `/demo/orders/${made.body.data.order.id}`, t.SALESPERSON)).body.data;
      assert.ok(detail.refunds && Array.isArray(detail.refunds.payments), "the order page has its Refund section");
      assert.equal(detail.items[0].quantity, 2);
      const c360 = (await call("GET", `/demo/customers/${lead.id}`, t.SALESPERSON)).body.data;
      assert.ok(c360.orders.some((o: any) => o.id === made.body.data.order.id));
      assert.equal((await call("GET", `/demo/customers/${lead.id}`, t.HR)).status, 403);
    } finally {
      close();
    }
  });
});

describe("lead import", () => {
  it("reads a real .csv and .xlsx upload, previews, maps, creates demo leads once, skips duplicates, and reports problems", async () => {
    const { call, upload, t, close } = await boot();
    try {
      assert.equal((await upload("/demo/lead/leads/import/file", t.SALESPERSON, "x.csv", "a")).status, 403);
      const csv = ["Full Name,Mobile Number,City", "Import One,+910000066001,Pune", "Import Two,+910000066002,Mumbai", "Dup Person,+910000066001,Nashik", "No Phone,,Surat", ""].join("\n");
      const up = await upload("/demo/lead/leads/import/file", t.ADMIN, "people.csv", csv);
      assert.equal(up.status, 200, JSON.stringify(up.body));
      assert.deepEqual([up.body.data.totalRows, up.body.data.preview.eligibleRows, up.body.data.preview.missingPhone], [4, 2, 1]);
      assert.equal(up.body.data.mapping["Mobile Number"], "mobile");
      const id = up.body.data.batchId as string;
      assert.equal((await call("PATCH", `/demo/lead/leads/import/${id}/mapping`, t.ADMIN, { mapping: { City: "bogus" } })).status, 400);
      assert.equal((await call("PATCH", `/demo/lead/leads/import/${id}/mapping`, t.ADMIN, { mapping: { City: "city" } })).status, 200);
      const done = (await call("POST", `/demo/lead/leads/import/${id}/start`, t.ADMIN, {})).body.data;
      assert.deepEqual([done.status, done.created, done.failed], ["COMMITTED", 2, 1]);
      assert.equal(((await call("POST", `/demo/lead/leads/import/${id}/start`, t.ADMIN, {})).body.data.created), 2, "starting twice creates nothing more");
      const found = (await call("GET", "/demo/lead/leads?search=Import%20One", t.ADMIN)).body.data.data as any[];
      assert.equal(found.length, 1);
      assert.match((await call("GET", `/demo/lead/leads/import/${id}/report`, t.ADMIN)).type, /csv/);
      const book = new ExcelJS.Workbook();
      const sheet = book.addWorksheet("Leads");
      sheet.addRow(["Name", "Phone", "Email"]);
      sheet.addRow(["Excel Person", "9000066003", "x@example.com"]);
      const xlsx = await upload("/demo/lead/leads/import/file", t.MANAGER, "people.xlsx", Buffer.from(await book.xlsx.writeBuffer()));
      assert.equal(xlsx.body.data.preview.eligibleRows, 1);
      assert.equal((await upload("/demo/lead/leads/import/file", t.ADMIN, "notes.txt", "hello")).status, 400);
      const other = (await call("POST", "/demo/session")).body.data.accessToken;
      assert.equal((await call("GET", `/demo/lead/leads/import/${id}/progress`, other)).status, 404, "another session cannot see this import");
    } finally {
      close();
    }
  });
});

describe("attendance", () => {
  it("a Telecaller clocks in, takes a break within the team limit, and ends the shift; the board, report and calendar follow", async () => {
    const { call, t, close } = await boot();
    try {
      assert.equal((await call("GET", "/demo/attendance/me", t.MANAGER)).status, 403);
      assert.equal((await call("POST", "/demo/attendance/status", t.SALESPERSON, { status: "TEA_BREAK" })).status, 409, "start the shift first");
      const started = await call("POST", "/demo/attendance/start", t.SALESPERSON);
      assert.ok([200, 201].includes(started.status));
      assert.equal((await call("POST", "/demo/attendance/status", t.SALESPERSON, { status: "ON_CALL" })).status, 400, "ON_CALL is set by the system");
      assert.equal((await call("PUT", "/demo/attendance/break-limit", t.MANAGER, { maxConcurrentBreaks: 0 })).body.data.maxConcurrentBreaks, 0);
      const blocked = await call("POST", "/demo/attendance/status", t.SALESPERSON, { status: "LUNCH_BREAK" });
      if (blocked.status === 409) assert.match(blocked.body.message, /Break limit/);
      await call("PUT", "/demo/attendance/break-limit", t.MANAGER, { maxConcurrentBreaks: null });
      assert.equal((await call("POST", "/demo/attendance/status", t.SALESPERSON, { status: "LUNCH_BREAK" })).body.data.session.status, "LUNCH_BREAK");
      const board = (await call("GET", "/demo/attendance/team", t.MANAGER)).body.data.members as any[];
      assert.equal(board.length, 4);
      assert.ok(board.some((m) => m.status === "LUNCH_BREAK" || m.status === "OFFLINE"));
      assert.equal((await call("POST", "/demo/attendance/end", t.SALESPERSON)).status, 200);
      assert.equal((await call("POST", "/demo/attendance/end", t.SALESPERSON)).status, 409);
      const rec = (await call("GET", "/demo/attendance/records?from=2026-01-01&to=2026-01-31", t.ADMIN)).body.data;
      assert.equal(rec.employees.length, 7);
      assert.equal(rec.range.days.length, 31);
      assert.ok(rec.summary.present + rec.summary.absent === rec.summary.expected);
      const mine = (await call("GET", "/demo/attendance/records?from=2026-01-01&to=2026-01-31", t.SALESPERSON)).body.data;
      assert.equal(mine.employees.length, 1, "a Telecaller sees only their own attendance");
      assert.equal((await call("GET", "/demo/attendance/records?from=2026-02-01&to=2026-01-01", t.ADMIN)).status, 400);
      assert.equal((await call("GET", "/demo/attendance/report", t.HR)).status, 403);
    } finally {
      close();
    }
  });
});

describe("abandoned leads, recordings, performance matrix and incentives", () => {
  it("abandoned checkouts: filter, open, record a recovery action (no call placed), assign within scope; recordings list for Admin and Manager only", async () => {
    const { call, t, close } = await boot();
    try {
      const list = (await call("GET", "/demo/abandonments?dateRange=all&pageSize=50", t.ADMIN)).body.data;
      assert.ok(list.items.length > 10 && list.summary.total >= list.items.length);
      const tele = (await call("GET", "/demo/abandonments?dateRange=all&pageSize=200", t.SALESPERSON)).body.data;
      assert.ok(tele.summary.total < list.summary.total, "a Telecaller sees only their own");
      const item = tele.items[0];
      const detail = (await call("GET", `/demo/abandonments/${item.id}`, t.SALESPERSON)).body.data;
      assert.equal(detail.id, item.id);
      assert.equal((await call("POST", `/demo/abandonments/${item.id}/recovery-actions`, t.SALESPERSON, { type: "TELEPORT" })).status, 400);
      const acted = await call("POST", `/demo/abandonments/${item.id}/recovery-actions`, t.SALESPERSON, { type: "CALL", status: "SUCCESS", notes: "Spoke to customer" });
      assert.equal(acted.status, 201);
      assert.match(acted.body.message, /nothing was dialled/);
      assert.equal(acted.body.data.recoveryActions.length, 1);
      assert.equal((await call("GET", `/demo/abandonments/by-lead/${item.lead.id}`, t.SALESPERSON)).body.data.id, item.id);
      assert.equal((await call("GET", "/demo/abandonments/my-summary", t.SALESPERSON)).status, 200, "literal paths are not swallowed by /:id");
      assert.equal((await call("GET", `/demo/abandonments/${list.items[0].id}`, t.HR)).status, 403);
      const team = (await call("GET", "/demo/abandonments/telecallers", t.MANAGER)).body.data.telecallers as any[];
      const mgr = (await call("GET", "/demo/abandonments?dateRange=all&pageSize=50&assignment=UNASSIGNED_TELECALLER", t.MANAGER)).body.data.items as any[];
      if (mgr[0]) assert.equal((await call("POST", "/demo/abandonments/bulk/assign-salesperson", t.MANAGER, { abandonmentIds: [mgr[0].id], method: "MANUAL", salespersonId: team[0].id })).body.data.assignedCount, 1);
      assert.equal((await call("POST", "/demo/abandonments/bulk/assign-manager", t.MANAGER, { abandonmentIds: [], method: "MANUAL" })).status, 403, "only Admin assigns managers");
      assert.equal((await call("GET", "/demo/abandonments/call-recordings", t.SALESPERSON)).status, 403);
      const recs = (await call("GET", "/demo/abandonments/call-recordings?pageSize=20", t.ADMIN)).body.data;
      assert.ok(recs.items.length > 0 && recs.items[0].playUrl === null && /no audio/i.test(recs.items[0].unavailableReason));
      const sum = (await call("GET", "/demo/abandonments/call-recordings/summary", t.ADMIN)).body.data;
      assert.equal(sum.totalRecordings, recs.pagination.totalItems);
    } finally {
      close();
    }
  });

  it("exports: a real Excel of selected or matching rows, downloaded by a short-lived key, private to the session; a ZIP is refused", async () => {
    const { call, t, close } = await boot();
    try {
      const day = { from: "2026-01-01", to: "2026-01-01" };
      assert.equal((await call("POST", "/demo/abandonments/recordings/exports", t.SALESPERSON, { kind: "EXCEL", ...day })).status, 403);
      assert.equal((await call("POST", "/demo/abandonments/recordings/exports", t.ADMIN, { kind: "ZIP", ...day })).status, 422);
      const list = (await call("GET", "/demo/abandonments?dateRange=all&pageSize=3", t.ADMIN)).body.data.items as any[];
      const job = (await call("POST", "/demo/abandonments/recordings/exports", t.ADMIN, { kind: "EXCEL", ...day, filters: { ids: [list[0].id, list[1].id] } })).body.data;
      assert.deepEqual([job.status, job.total, job.selection, job.callRecordings], ["COMPLETED", 2, "IDS", false]);
      const all = (await call("POST", "/demo/abandonments/recordings/exports", t.ADMIN, { kind: "EXCEL", ...day, filters: { matching: true, dateRange: "all" } })).body.data;
      assert.equal(all.total, (await call("GET", "/demo/abandonments?dateRange=all&pageSize=1", t.ADMIN)).body.data.pagination.totalItems);
      const recFilters = { from: "2020-01-01", to: "2030-01-01" };
      const recs = (await call("POST", "/demo/abandonments/recordings/exports", t.ADMIN, { kind: "EXCEL", ...recFilters, filters: { callRecordings: recFilters } })).body.data;
      assert.equal(recs.total, (await call("GET", "/demo/abandonments/call-recordings/summary?from=2020-01-01&to=2030-01-01", t.ADMIN)).body.data.totalRecordings);
      assert.equal(((await call("GET", "/demo/abandonments/recordings/exports", t.ADMIN)).body.data as any[]).length, 3);
      assert.equal(((await call("GET", "/demo/abandonments/recordings/exports", t.MANAGER)).body.data as any[]).length, 0, "another user does not see them");
      const url = (await call("POST", `/demo/abandonments/recordings/exports/${job.id}/download-link`, t.ADMIN)).body.data.url as string;
      const file = await call("GET", url);
      assert.equal(file.status, 200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(file.buf as never);
      assert.equal(wb.worksheets[0]!.rowCount, 3);
      assert.equal((await call("GET", `/demo/abandonments/recordings/exports/${job.id}/file?key=wrong`)).status, 404);
      assert.equal((await call("GET", url.replace(job.id, recs.id))).status, 404, "a key opens only its own file");
      const other = (await call("POST", "/demo/session")).body.data.accessToken;
      assert.equal((await call("GET", `/demo/abandonments/recordings/exports/${job.id}`, other)).status, 404);
    } finally {
      close();
    }
  });

  it("performance matrix is Admin/Manager only; incentives follow the real approval rules and record, never move, money", async () => {
    const { call, t, close } = await boot();
    try {
      assert.equal((await call("GET", "/demo/performance-matrix", t.SALESPERSON)).status, 403);
      const m = (await call("GET", "/demo/performance-matrix", t.MANAGER)).body.data;
      assert.equal(m.rows.length, 4);
      assert.equal(m.slots.length, 10);
      assert.equal((await call("GET", "/demo/performance-matrix?date=2099-01-01", t.MANAGER)).status, 400);

      const month = "2026-10";
      const overview = (await call("GET", `/demo/incentives/overview?month=${month}`, t.ADMIN)).body.data;
      assert.equal(overview.rows.length, 7);
      // a month still running is "In Progress" for everyone undecided, with each person's own last day - never "Eligible" or an all-absent column
      const running = (await call("GET", "/demo/incentives/overview", t.ADMIN)).body.data.rows as any[];
      assert.ok(running.every((r) => r.eligibility === "IN_PROGRESS" && r.approvalStatus === "NOT_DUE"));
      assert.ok(running.every((r) => r.performance.day && typeof r.performance.day.present === "boolean"));
      const eligible = overview.rows.find((r: any) => r.status === "ELIGIBLE");
      const mine = (await call("GET", `/demo/incentives/me?month=${month}`, t.SALESPERSON)).body.data;
      assert.equal(mine.salesperson.name, "Priya Demo");
      assert.equal((await call("POST", "/demo/incentives/me/queries", t.SALESPERSON, { month, message: "x" })).status, 400);
      const q = await call("POST", "/demo/incentives/me/queries", t.SALESPERSON, { month, message: "Why is my revenue lower than expected?" });
      assert.equal(q.status, 201);
      assert.equal((await call("POST", `/demo/incentives/queries/${q.body.data.id}/resolve`, t.ADMIN, { response: "Cancelled orders are excluded." })).body.data.status, "RESOLVED");
      assert.equal((await call("POST", `/demo/incentives/queries/${q.body.data.id}/resolve`, t.ADMIN, { response: "again" })).status, 409);
      const notEligible = overview.rows.find((r: any) => r.status === "NOT_ELIGIBLE");
      if (notEligible) assert.equal((await call("POST", `/demo/incentives/salespeople/${notEligible.id}/${month}/approve`, t.ADMIN)).status, 409, "a missed condition cannot be approved");
      if (eligible) {
        const id = eligible.id;
        assert.equal((await call("POST", `/demo/incentives/salespeople/${id}/${month}/payment`, t.ADMIN, { paymentRef: "UTR12345" })).status, 409, "pay only after approval");
        assert.equal((await call("POST", `/demo/incentives/salespeople/${id}/${month}/approve`, t.ADMIN)).body.data.record.status, "APPROVED");
        assert.equal((await call("POST", `/demo/incentives/salespeople/${id}/${month}/approve`, t.ADMIN)).status, 409);
        const paid = await call("POST", `/demo/incentives/salespeople/${id}/${month}/payment`, t.ADMIN, { paymentRef: "UTR12345", note: "Paid in cash", paidOn: "2026-11-01" });
        assert.equal(paid.body.data.record.paymentRef, "UTR12345");
        assert.equal(paid.body.data.record.status, "PAID");
        assert.match(paid.body.message, /no money moved/);
        assert.equal((await call("POST", `/demo/incentives/salespeople/${id}/${month}/reopen`, t.ADMIN)).status, 409, "a paid month stays paid");
        assert.ok(((await call("GET", "/demo/incentives/audit", t.ADMIN)).body.data as any[]).some((a) => a.action === "PAID"));
      }
      const policy = (await call("GET", "/demo/incentives/policy", t.ADMIN)).body.data;
      assert.equal((await call("PUT", "/demo/incentives/policy", t.ADMIN, { rules: { ...policy.rules, slabs: [{ minRevenue: 100, amount: 5 }, { minRevenue: 100, amount: 9 }] } })).status, 400, "duplicate slab starts are refused");
      assert.equal((await call("PUT", "/demo/incentives/policy", t.ADMIN, { rules: { ...policy.rules, slabs: [{ minRevenue: 1000, amount: 100 }, { minRevenue: 5000, percent: 5 }], percentBasis: "TOTAL" } })).status, 200);
    } finally {
      close();
    }
  });

  // The real routes (incentives.routes.ts) give Admin and Manager the same eleven incentive endpoints, with no team filter.
  for (const role of ["ADMIN", "MANAGER"] as const) {
    it(`${role} can use every incentive screen and workflow, for every salesperson`, async () => {
      const { call, t, close } = await boot();
      try {
        const as = (method: string, path: string, body?: unknown) => call(method, `/demo/incentives${path}`, t[role], body);
        const month = "2026-10";
        const overview = await as("GET", `/overview?month=${month}`);
        assert.equal(overview.status, 200);
        const rows = overview.body.data.rows as any[];
        assert.equal(rows.length, 7, "all salespeople, both managers' teams");
        for (const r of rows) assert.equal((await as("GET", `/salespeople/${r.id}/${month}`)).status, 200, r.name);
        assert.ok(Array.isArray((await as("GET", `/salespeople/${rows[0].id}/${month}`)).body.data.history));

        const q = (await call("POST", "/demo/incentives/me/queries", t.SALESPERSON, { month, message: "Please check my revenue for the month." })).body.data;
        assert.ok(((await as("GET", "/queries")).body.data as any[]).some((x) => x.id === q.id));
        assert.equal((await as("POST", `/queries/${q.id}/resolve`, { response: "Checked." })).body.data.status, "RESOLVED");

        const policy = (await as("GET", "/policy")).body.data;
        assert.equal((await as("PUT", "/policy", { rules: policy.rules })).status, 200);

        const eligible = rows.find((r) => r.status === "ELIGIBLE");
        assert.ok(eligible, "the seeded month has an eligible salesperson");
        const base = `/salespeople/${eligible.id}/${month}`;
        assert.equal((await as("POST", `${base}/reject`, { reason: "Checking the numbers" })).body.data.record.status, "REJECTED");
        assert.equal((await as("POST", `${base}/reopen`)).status, 200);
        assert.equal((await as("POST", `${base}/payment`, { paymentRef: "UTR12345" })).status, 409, "pay only after approval");
        assert.equal((await as("POST", `${base}/approve`)).body.data.record.status, "APPROVED");
        assert.equal((await as("POST", `${base}/payment`, { paymentRef: "UTR12345" })).body.data.record.status, "PAID");
        assert.equal((await as("POST", `${base}/reopen`)).status, 409, "a paid month stays paid");
        assert.ok(((await as("GET", "/audit")).body.data as any[]).some((a) => a.action === "PAID"));
        assert.equal((await as("GET", "/me")).status, 403, "the personal plan is the salesperson's only");
      } finally {
        close();
      }
    });
  }

  it("HR and Telecaller are refused every incentive management endpoint, and one demo session's decisions never reach another", async () => {
    const { call, t, close } = await boot();
    try {
      const month = "2026-10";
      const rows = (await call("GET", `/demo/incentives/overview?month=${month}`, t.MANAGER)).body.data.rows as any[];
      const eligible = rows.find((r) => r.status === "ELIGIBLE");
      const base = `/salespeople/${eligible.id}/${month}`;
      const managed: [string, string][] = [["GET", "/overview"], ["GET", "/policy"], ["PUT", "/policy"], ["GET", "/queries"], ["POST", "/queries/x/resolve"], ["GET", "/audit"], ["GET", base], ["POST", `${base}/approve`], ["POST", `${base}/payment`], ["POST", `${base}/reject`], ["POST", `${base}/reopen`]];
      for (const role of ["HR", "SALESPERSON"]) for (const [method, path] of managed) assert.equal((await call(method, `/demo/incentives${path}`, t[role], method === "GET" ? undefined : {})).status, 403, `${role} ${method} ${path}`);

      assert.equal((await call("POST", `/demo/incentives${base}/approve`, t.MANAGER)).status, 200);
      const other = (await call("POST", "/demo/session")).body.data.accessToken;
      assert.equal((await call("GET", `/demo/incentives${base}`, other)).body.data.record, null);
    } finally {
      close();
    }
  });
});

describe("WhatsApp and report automation (simulated)", () => {
  it("inbox: only own conversations, a reply is recorded not sent, a number ending in 7 fails; read, handoff and archive work", async () => {
    const { call, t, close } = await boot();
    try {
      const mine = (await call("GET", "/demo/whatsapp/conversations", t.SALESPERSON)).body.data.items as any[];
      const all = (await call("GET", "/demo/whatsapp/conversations?pageSize=100", t.ADMIN)).body.data.items as any[];
      assert.ok(mine.length > 0 && mine.length < all.length);
      const c = mine.find((x) => !x.mobile.endsWith("7"))!;
      assert.equal((await call("GET", `/demo/whatsapp/conversations/${all.find((x) => !mine.some((m) => m.leadId === x.leadId))!.leadId}`, t.SALESPERSON)).status, 404);
      const sent = await call("POST", `/demo/whatsapp/conversations/${c.leadId}/messages`, t.SALESPERSON, { text: "Hello from the demo" });
      assert.equal(sent.status, 201);
      assert.match(sent.body.message, /nothing was sent/);
      const history = (await call("GET", `/demo/whatsapp/messages?leadId=${c.leadId}&pageSize=50`, t.SALESPERSON)).body.data.items as any[];
      assert.equal(history.at(-1).body, "Hello from the demo");
      assert.equal((await call("POST", `/demo/whatsapp/conversations/${c.leadId}/read`, t.SALESPERSON)).status, 200);
      assert.equal((await call("POST", `/demo/whatsapp/conversations/${c.leadId}/handoff`, t.SALESPERSON)).body.data.mode, "HUMAN");
      assert.equal((await call("POST", `/demo/whatsapp/conversations/${c.leadId}/archive`, t.SALESPERSON)).body.data.archived, true);
      assert.ok(!((await call("GET", "/demo/whatsapp/conversations", t.SALESPERSON)).body.data.items as any[]).some((x) => x.leadId === c.leadId));
      assert.equal((await call("POST", "/demo/whatsapp/messages/template", t.SALESPERSON, { leadId: c.leadId, templateId: "nope" })).status, 404);
      assert.equal((await call("GET", "/demo/whatsapp/cloud-config", t.MANAGER)).status, 403);
    } finally {
      close();
    }
  });

  it("templates: create, validate, submit, sync approves or rejects, in-use templates are kept; automations and campaigns need approved templates", async () => {
    const { call, t, close } = await boot();
    try {
      assert.equal((await call("POST", "/demo/whatsapp/templates", t.MANAGER, { name: "demo_new", body: "Hi" })).status, 403);
      assert.equal((await call("POST", "/demo/whatsapp/templates", t.ADMIN, { name: "Bad Name", body: "Hi" })).status, 400);
      const made = await call("POST", "/demo/whatsapp/templates", t.ADMIN, { name: "demo_new_offer", provider: "META", language: "en", category: "MARKETING", body: "Hi {{name}}, a new offer for you." });
      assert.equal(made.status, 201);
      assert.deepEqual(made.body.data.variables, ["name"]);
      assert.equal((await call("POST", "/demo/whatsapp/templates", t.ADMIN, { name: "demo_new_offer", language: "en", body: "x" })).status, 409);
      const id = made.body.data.id as string;
      assert.equal((await call("PATCH", "/demo/whatsapp/automations/PAYMENT_PENDING", t.ADMIN, { templateId: id })).status, 400, "a draft cannot be used");
      assert.equal((await call("POST", `/demo/whatsapp/templates/${id}/submit`, t.ADMIN)).body.data.status, "PENDING");
      assert.equal(((await call("POST", "/demo/whatsapp/templates/sync", t.ADMIN)).body.data.updated) >= 1, true);
      assert.equal((await call("GET", `/demo/whatsapp/templates/${id}`, t.ADMIN)).body.data.status, "APPROVED");
      assert.equal((await call("PATCH", "/demo/whatsapp/automations/PAYMENT_PENDING", t.ADMIN, { templateId: id, enabled: true })).body.data.enabled, true);
      assert.equal((await call("DELETE", `/demo/whatsapp/templates/${id}`, t.ADMIN)).status, 409, "an automation uses it");
      const camp = await call("POST", "/demo/whatsapp/campaigns", t.ADMIN, { name: "Winter promo", templateId: id, filters: { hasOrders: true } });
      assert.equal(camp.status, 201);
      assert.ok((await call("POST", "/demo/whatsapp/campaigns/preview", t.ADMIN, { filters: { hasOrders: true } })).body.data.count > 0);
      const launched = await call("POST", `/demo/whatsapp/campaigns/${camp.body.data.id}/launch`, t.ADMIN, {});
      assert.equal(launched.body.data.status, "COMPLETED");
      assert.match(launched.body.message, /no message was sent/);
      assert.equal(launched.body.data.stats.totalRecipients, launched.body.data.stats.sent + launched.body.data.stats.failed + launched.body.data.stats.skipped);
      assert.equal((await call("POST", `/demo/whatsapp/campaigns/${camp.body.data.id}/launch`, t.ADMIN, {})).status, 409, "a finished campaign cannot be launched again");
      const rec = (await call("GET", `/demo/whatsapp/campaigns/${camp.body.data.id}/recipients?pageSize=100`, t.MANAGER)).body.data;
      assert.equal(rec.pagination.totalItems, launched.body.data.stats.totalRecipients);
      assert.equal((await call("POST", `/demo/whatsapp/campaigns/${camp.body.data.id}/duplicate`, t.ADMIN)).body.data.status, "DRAFT");
      assert.equal((await call("POST", `/demo/whatsapp/campaigns/${camp.body.data.id}/cancel`, t.ADMIN)).status, 409);
    } finally {
      close();
    }
  });

  it("cloud config drops secrets, the test is a made-up success; report automation saves, previews, test-sends, fails and retries without sending anything", async () => {
    const { call, t, close } = await boot();
    try {
      const secret = "EAAB-super-secret-token-123";
      assert.equal((await call("POST", "/demo/whatsapp/cloud-config", t.ADMIN, { phoneNumberId: "abc", businessAccountId: "1", credentials: {} })).status, 400);
      const saved = await call("POST", "/demo/whatsapp/cloud-config", t.ADMIN, { phoneNumberId: "100000000000009", businessAccountId: "200000000000009", confirmOverwrite: true, credentials: { accessToken: secret, appSecret: "s", verifyToken: "v" } });
      assert.equal(saved.status, 201);
      assert.equal(JSON.stringify(saved.body).includes(secret), false, "the token is never echoed");
      assert.equal(JSON.stringify((await call("GET", "/demo/whatsapp/cloud-config", t.ADMIN)).body).includes(secret), false);
      assert.match((await call("POST", "/demo/whatsapp/cloud-config/test", t.ADMIN)).body.data.message, /Simulated/);
      assert.equal((await call("DELETE", "/demo/whatsapp/cloud-config", t.ADMIN)).status, 200);
      assert.equal((await call("GET", "/demo/whatsapp/cloud-config", t.ADMIN)).body.data.configured, false);

      assert.equal((await call("GET", "/demo/report-automation/config", t.HR)).status, 403);
      const cfg = (await call("GET", "/demo/report-automation/config", t.MANAGER)).body.data;
      assert.ok(cfg.recipients[0].phone.includes("*"), "phone numbers are masked");
      const bad = { ...cfg, sendTime: "25:99", recipients: [{ phone: "+910000000101" }] };
      assert.equal((await call("PUT", "/demo/report-automation/config", t.MANAGER, bad)).status, 400);
      const saved2 = await call("PUT", "/demo/report-automation/config", t.MANAGER, { ...cfg, enabled: true, recipients: [{ name: "A", phone: "+910000000201" }, { name: "B", phone: "+910000000207" }], reportFor: "TODAY", dataDate: null });
      assert.equal(saved2.status, 200);
      const preview = (await call("GET", "/demo/report-automation/preview", t.MANAGER)).body.data;
      assert.equal(preview.data.people.length, 4);
      assert.match(preview.text, /Calls:/);
      const test = (await call("POST", "/demo/report-automation/test-send", t.MANAGER, { confirm: true })).body.data;
      assert.equal(test.kind, "TEST");
      const failed = test.recipients.find((r: any) => r.status === "FAILED");
      assert.ok(failed && /Simulated/.test(failed.error));
      assert.equal((await call("POST", `/demo/report-automation/deliveries/${failed.id}/retry`, t.MANAGER, { part: "TEXT" })).body.data.status, "FAILED", "this number stays unreachable");
      assert.equal((await call("POST", "/demo/report-automation/test-send", t.MANAGER, {})).status, 400, "a test send needs confirmation");
      assert.equal((await call("DELETE", `/demo/report-automation/deliveries/${test.id}`, t.MANAGER)).status, 403, "only Admin deletes runs");
      assert.equal((await call("DELETE", `/demo/report-automation/deliveries/${test.id}`, t.ADMIN)).status, 200);
      const sched = (await call("GET", "/demo/report-automation/scheduled", t.ADMIN)).body.data;
      assert.ok(sched.upcoming.length > 0);
      assert.equal((await call("POST", "/demo/report-automation/scheduled/cancel", t.ADMIN, { occurrenceDate: sched.upcoming[0].occurrenceDate })).status, 200);
      assert.ok(!((await call("GET", "/demo/report-automation/scheduled", t.ADMIN)).body.data.upcoming as any[]).some((r) => r.occurrenceDate === sched.upcoming[0].occurrenceDate));
      assert.equal((await call("GET", "/demo/report-automation/status", t.ADMIN)).body.data.scheduler.running, true);
    } finally {
      close();
    }
  });
});
