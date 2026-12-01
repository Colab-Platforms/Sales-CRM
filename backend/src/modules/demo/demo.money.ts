// Demo workflows for orders, payments, refunds, reconciliation, shipping and the audit trail. Every "integration" here is SIMULATED against the session's own in-memory
// data: no Cashfree, Shiprocket, Shopify or WhatsApp call exists in this file (demo.isolation.test.ts enforces it). A few operations fail on purpose, with a
// realistic reason, so the failure states of the real screens can be seen.
import type { Request } from "express";
import { DAY, HOUR, demoId, type DemoOrder, type DemoWorld } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import * as views from "./demo.views.js";

const iso = (ms: number) => new Date(ms).toISOString();
const money = (n: number) => n.toFixed(2);
const text = (v: unknown, max = 300): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const paging = (q: Record<string, unknown>, size = 20) => ({ page: Math.max(Number(q.page) || 1, 1), pageSize: Math.min(Math.max(Number(q.pageSize) || size, 1), 200) });
const pagination = (page: number, pageSize: number, totalItems: number) => ({ page, pageSize, totalItems, totalPages: Math.max(1, Math.ceil(totalItems / pageSize)) });
const seq = (id: string) => Number(id.slice(-4));
const paymentIdOf = (o: DemoOrder) => demoId(15, seq(o.id));
const shipmentIdOf = (o: DemoOrder) => demoId(16, seq(o.id));

type Meta = { prevStatus?: DemoOrder["status"] };
const meta = (o: DemoOrder) => o as DemoOrder & Meta;

export function logAudit(w: DemoWorld, type: string, title: string, actorId: string | null, o?: DemoOrder, description: string | null = null): void {
  w.extra.audit.unshift({ id: demoId(28, ++w.extra.counter), at: Date.now(), actorId, type, title, description, leadId: o?.leadId ?? null, orderId: o?.id ?? null });
}

const leadOfW = (world: DemoWorld, o: DemoOrder) => world.leads.find((l) => l.id === o.leadId)!;
const actorOf = (world: DemoWorld, id: string | null) => { const u = world.users.find((x) => x.id === id); return u ? { id: u.id, name: u.name, role: u.role } : null; };
export const refundView = (world: DemoWorld, r: DemoWorld["extra"]["refunds"][number]) => {
  const o = world.orders.find((x) => x.id === r.orderId)!;
  const l = leadOfW(world, o);
  const open = world.extra.refunds.filter((x) => x.orderId === o.id && x.status !== "REJECTED").reduce((t, x) => t + x.amount, 0);
  return { id: r.id, orderId: o.id, orderNumber: o.orderNumber, orderStatus: o.status, customer: { leadId: l.id, name: `${l.firstName} ${l.lastName}`, mobile: l.mobile }, paymentId: paymentIdOf(o), paymentMethod: o.method, currency: "INR", paymentAmount: money(o.total), refundedAmount: money(r.executionStatus === "COMPLETED" ? r.amount : 0), amount: money(r.amount), remainingRefundableAmount: money(Math.max(o.total - open, 0)), reason: r.reason, status: r.status, requestedBy: actorOf(world, r.requestedById), decidedBy: actorOf(world, r.decidedById), decisionAt: r.decisionAt ? iso(r.decisionAt) : null, decisionNote: r.decisionNote, executionStatus: r.executionStatus, refundId: r.executionStatus ? `demo-refund-${seq(r.id)}` : null, cfRefundId: null, providerStatus: r.executionStatus, executionStartedAt: r.executionAt ? iso(r.executionAt) : null, executionCompletedAt: r.executionStatus === "COMPLETED" && r.executionAt ? iso(r.executionAt + HOUR) : null, executedBy: r.executionStatus ? actorOf(world, r.decidedById) : null, failureReason: r.executionStatus === "FAILED" ? "Simulated: the bank declined the refund." : null, createdAt: iso(r.createdAt) };
};

/** The order page's Refund section: each payment's refundable balance and the order's refund requests. */
export function refundInfo(world: DemoWorld, o: DemoOrder) {
  const open = world.extra.refunds.filter((r) => r.orderId === o.id && r.status !== "REJECTED").reduce((t, r) => t + r.amount, 0);
  const paid = o.paymentStatus === "SUCCESS";
  const done = world.extra.refunds.filter((r) => r.orderId === o.id && r.executionStatus === "COMPLETED").reduce((t, r) => t + r.amount, 0);
  return {
    orderStatus: o.status,
    payments: [{ paymentId: paymentIdOf(o), method: o.method, status: o.paymentStatus, currency: "INR", amount: money(o.total), refundedAmount: money(done), reservedAmount: money(Math.max(open - done, 0)), refundableAmount: money(paid ? Math.max(o.total - open, 0) : 0), eligible: paid && o.total - open > 0, ineligibleReason: paid ? (o.total - open > 0 ? null : "The full amount is already requested or refunded.") : "Only a successful payment can be refunded." }],
    requests: world.extra.refunds.filter((r) => r.orderId === o.id).map((r) => refundView(world, r)),
  };
}

export function registerMoney(router: import("express").Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const staff = roles("ADMIN", "MANAGER");
  const sellers = roles("ADMIN", "MANAGER", "SALESPERSON");
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
  const scoped = (req: Request) => views.ordersFor(w(req), v(req));
  const findOrder = (req: Request, id = String(req.params.id ?? req.params.orderId)) => scoped(req).find((o) => o.id === id);
  const leadOf = (world: DemoWorld, o: DemoOrder) => world.leads.find((l) => l.id === o.leadId)!;

  // ---- audit trail -------------------------------------------------------------------------------------------------------------------------------------
  router.get("/audit", sellers, (req, res) => {
    const world = w(req);
    const me = v(req);
    const visibleLeads = new Set(views.leadsFor(world, me).map((l) => l.id));
    const q = req.query as Record<string, unknown>;
    let rows = world.extra.audit.filter((a) => me.role === "ADMIN" || (a.leadId !== null && visibleLeads.has(a.leadId)));
    if (text(q.type)) rows = rows.filter((a) => a.type === q.type);
    if (text(q.actorId)) rows = rows.filter((a) => a.actorId === q.actorId);
    if (text(q.orderId)) rows = rows.filter((a) => a.orderId === q.orderId);
    if (text(q.leadId)) rows = rows.filter((a) => a.leadId === q.leadId);
    if (text(q.dateFrom)) rows = rows.filter((a) => a.at >= Date.parse(String(q.dateFrom)));
    if (text(q.dateTo)) rows = rows.filter((a) => a.at <= Date.parse(String(q.dateTo)));
    const s = text(q.search).toLowerCase();
    const users = views.userMap(world);
    const leads = new Map(world.leads.map((l) => [l.id, l]));
    const orders = new Map(world.orders.map((o) => [o.id, o]));
    if (s) rows = rows.filter((a) => `${a.title} ${a.description ?? ""} ${leads.get(a.leadId ?? "")?.leadNumber ?? ""} ${orders.get(a.orderId ?? "")?.orderNumber ?? ""}`.toLowerCase().includes(s));
    const p = paging(q);
    const items = rows.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((a) => {
      const l = a.leadId ? leads.get(a.leadId) : undefined;
      const o = a.orderId ? orders.get(a.orderId) : undefined;
      const actor = a.actorId ? users.get(a.actorId) : undefined;
      return { id: a.id, occurredAt: iso(a.at), actor: actor ? { id: actor.id, name: actor.name } : null, actorRole: actor?.role ?? null, type: a.type, entityType: null, entityId: null, leadId: a.leadId, customer: l ? { leadId: l.id, leadNumber: l.leadNumber, name: `${l.firstName} ${l.lastName}` } : null, order: o ? { id: o.id, orderNumber: o.orderNumber, externalNumber: null } : null, title: a.title, description: a.description, oldValue: null, newValue: null, metadata: null, source: "USER" };
    });
    ok(res, { items, pagination: pagination(p.page, p.pageSize, rows.length) });
  });

  // ---- reconciliation (Admin, Manager) -----------------------------------------------------------------------------------------------------------------
  const reconStatus = (o: DemoOrder) => (o.paymentStatus === "SUCCESS" ? "PAID" : o.paymentStatus === "FAILED" ? "FAILED" : "PENDING");
  router.get("/orders/reconciliation", staff, (req, res) => {
    const world = w(req);
    const q = req.query as Record<string, unknown>;
    let rows = scoped(req).filter((o) => o.status !== "PENDING_PAYMENT");
    if (text(q.paymentStatus)) rows = rows.filter((o) => (q.paymentStatus === "NONE" ? false : o.paymentStatus === q.paymentStatus));
    if (text(q.paymentMode)) rows = rows.filter((o) => (o.method === "COD" ? "COD" : "PREPAID") === q.paymentMode);
    if (text(q.reconciliationStatus)) rows = rows.filter((o) => reconStatus(o) === q.reconciliationStatus);
    if (text(q.dateFrom)) rows = rows.filter((o) => o.at >= Date.parse(String(q.dateFrom)));
    if (text(q.dateTo)) rows = rows.filter((o) => o.at <= Date.parse(String(q.dateTo)));
    const s = text(q.search).toLowerCase();
    const leads = new Map(world.leads.map((l) => [l.id, l]));
    if (s) rows = rows.filter((o) => { const l = leads.get(o.leadId)!; return `${o.orderNumber} ${l.firstName} ${l.lastName} ${l.mobile}`.toLowerCase().includes(s); });
    rows = [...rows].sort((a, b) => b.at - a.at);
    const sum = (xs: DemoOrder[]) => xs.reduce((t, o) => t + o.total, 0);
    const paid = rows.filter((o) => o.paymentStatus === "SUCCESS" && o.status !== "CANCELLED");
    const pending = rows.filter((o) => o.paymentStatus === "PENDING" && o.status !== "CANCELLED");
    const refunded = world.extra.refunds.filter((r) => r.executionStatus === "COMPLETED" && rows.some((o) => o.id === r.orderId)).reduce((t, r) => t + r.amount, 0);
    const p = paging(q);
    ok(res, {
      summary: { orderCount: rows.length, grossOrderValue: money(sum(rows)), successfulPayments: money(sum(paid)), pendingPayments: money(sum(pending)), failedPayments: money(sum(rows.filter((o) => o.paymentStatus === "FAILED"))), refundedAmount: money(refunded), netRevenue: money(sum(paid) - refunded), outstandingAmount: money(sum(pending)), codOrderCount: rows.filter((o) => o.method === "COD").length, codValue: money(sum(rows.filter((o) => o.method === "COD"))), prepaidOrderCount: rows.filter((o) => o.method !== "COD").length, prepaidValue: money(sum(rows.filter((o) => o.method !== "COD"))) },
      items: rows.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((o) => { const l = leadOf(world, o); const isPaid = o.paymentStatus === "SUCCESS"; return { id: o.id, orderNumber: o.orderNumber, externalNumber: null, createdAt: iso(o.at), currency: "INR", customer: { leadId: l.id, leadNumber: l.leadNumber, name: `${l.firstName} ${l.lastName}` }, orderAmount: money(o.total), discountAmount: "0.00", paidAmount: money(isPaid ? o.total : 0), refundedAmount: "0.00", outstandingAmount: money(isPaid || o.status === "CANCELLED" ? 0 : o.total), paymentMode: o.method === "COD" ? "COD" : "PREPAID", paymentMethod: o.method, paymentStatus: o.paymentStatus, paymentProvider: o.method === "UPI" ? "demo-gateway" : null, transactionReference: isPaid ? `DEMOTXN${seq(o.id)}` : null, reconciliationStatus: reconStatus(o) }; }),
      pagination: pagination(p.page, p.pageSize, rows.length),
    });
  });

  // ---- order actions (simulated: nothing leaves the demo) ----------------------------------------------------------------------------------------------
  router.get("/orders/mine", roles("SALESPERSON"), (req, res) => {
    const world = w(req);
    const q = req.query as Record<string, unknown>;
    const rows = views.ordersFor(world, v(req)).filter((o) => o.sellerId === v(req).user.id && o.source === "SALESPERSON").sort((a, b) => b.at - a.at);
    const p = paging(q);
    ok(res, { items: rows.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((o) => views.mapOrderRow(world, o)), pagination: pagination(p.page, p.pageSize, rows.length) });
  });
  router.post("/orders/:id/cancel", sellers, (req, res) => {
    const o = findOrder(req);
    if (!o) return void fail(res, 404, "Order not found");
    const world = w(req);
    const already = o.status === "CANCELLED";
    if (!already) {
      if (o.status === "DELIVERED") return void fail(res, 409, "A delivered order cannot be cancelled.");
      meta(o).prevStatus = o.status;
      o.status = "CANCELLED";
      logAudit(world, "ORDER_CANCELLED", `Order ${o.orderNumber} cancelled`, v(req).user.id, o, text(body(req).reason) || null);
    }
    ok(res, { order: views.orderDetail(world, v(req), o.id), shopify: { status: "not_linked" }, paymentLink: { status: "none" }, alreadyCancelled: already }, already ? "Already cancelled" : "Order cancelled (demo - nothing was sent to Shopify)");
  });
  router.post("/orders/:id/revert-cancel", sellers, (req, res) => {
    const o = findOrder(req);
    if (!o) return void fail(res, 404, "Order not found");
    const was = o.status === "CANCELLED";
    if (was) {
      o.status = meta(o).prevStatus ?? "CONFIRMED";
      logAudit(w(req), "ORDER_STATUS_CHANGED", `Order ${o.orderNumber} cancellation reverted`, v(req).user.id, o);
    }
    ok(res, { order: views.orderDetail(w(req), v(req), o.id), restoredStatus: o.status, alreadyActive: !was }, "Cancellation reverted (demo)");
  });
  router.post("/orders/:id/mark-paid", sellers, (req, res) => {
    const o = findOrder(req);
    if (!o) return void fail(res, 404, "Order not found");
    if (!text(body(req).reason)) return void fail(res, 400, "Say how the payment was verified.");
    const already = o.paymentStatus === "SUCCESS";
    o.paymentStatus = "SUCCESS";
    if (!already) logAudit(w(req), "PAYMENT_STATUS_CHANGED", `Order ${o.orderNumber} marked as paid`, v(req).user.id, o, text(body(req).reason));
    ok(res, { orderId: o.id, orderNumber: o.orderNumber, alreadyPaid: already, orderStatus: o.status, payment: { id: paymentIdOf(o), verification: "MANUAL_EXTERNAL", amount: money(o.total), paidAt: iso(Date.now()) }, shopify: { linked: false, paymentSync: "pending" }, openCashfreeLink: false }, "Recorded (demo)");
  });
  router.post("/orders/:id/payment-links", sellers, (req, res) => {
    const o = findOrder(req, String(req.params.id));
    if (!o) return void fail(res, 404, "Order not found");
    if (o.paymentStatus === "SUCCESS") return void fail(res, 409, "This order is already paid.");
    logAudit(w(req), "PAYMENT_LINK_CREATED", `Payment link created for ${o.orderNumber}`, v(req).user.id, o);
    ok(res, { paymentId: paymentIdOf(o), orderId: o.id, linkId: `demo-link-${seq(o.id)}`, amount: money(o.total), currency: "INR", status: "PENDING", paymentUrl: `https://pay.example.invalid/demo/${seq(o.id)}`, expiresAt: iso(Date.now() + 2 * DAY), reused: false, webhookActive: false }, "Payment link created (demo - not a real link)", 201);
  });
  const byPayment = (req: Request) => scoped(req).find((o) => paymentIdOf(o) === req.params.id);
  router.post("/payments/:id/refresh", sellers, (req, res) => {
    const o = byPayment(req);
    if (!o) return void fail(res, 404, "Payment not found");
    ok(res, { paymentId: paymentIdOf(o), orderId: o.id, linkId: `demo-link-${seq(o.id)}`, amount: money(o.total), currency: "INR", status: o.paymentStatus, paymentUrl: null, expiresAt: null, reused: false }, "Status refreshed (demo)");
  });
  router.post("/payments/:id/cancel-link", sellers, (req, res) => {
    const o = byPayment(req);
    if (!o) return void fail(res, 404, "Payment not found");
    ok(res, { paymentId: paymentIdOf(o), orderId: o.id, linkId: `demo-link-${seq(o.id)}`, amount: money(o.total), currency: "INR", status: "FAILED", paymentUrl: null, expiresAt: null, reused: false }, "Link cancelled (demo)");
  });
  router.post("/payments/:id/send-whatsapp", sellers, (req, res) => {
    const o = byPayment(req);
    if (!o) return void fail(res, 404, "Payment not found");
    const l = leadOf(w(req), o);
    // a realistic failure: numbers ending in 7 "are not on WhatsApp"
    if (l.mobile.endsWith("7")) return void ok(res, { sent: false, via: null, provider: null, reason: "Simulated: this number is not registered on WhatsApp." });
    logAudit(w(req), "WHATSAPP_MESSAGE_SENT", `Payment link sent to ${l.firstName} ${l.lastName} (simulated)`, v(req).user.id, o);
    ok(res, { sent: true, via: "TEMPLATE", provider: "demo", templateName: "demo_payment_link", messageId: `demo-msg-${seq(o.id)}`, status: "SENT" }, "Message simulated - nothing was sent to the customer");
  });

  // ---- refund approvals (Admin, Manager) ---------------------------------------------------------------------------------------------------------------
  const visibleRefunds = (req: Request) => { const ids = new Set(scoped(req).map((o) => o.id)); return w(req).extra.refunds.filter((r) => ids.has(r.orderId)); };
  router.get("/refund-requests/pending-count", staff, (req, res) => ok(res, { count: visibleRefunds(req).filter((r) => r.status === "PENDING").length }));
  router.get("/refund-requests", staff, (req, res) => {
    const q = req.query as Record<string, unknown>;
    let rows = visibleRefunds(req).sort((a, b) => b.createdAt - a.createdAt);
    if (text(q.status) && q.status !== "ALL") rows = rows.filter((r) => r.status === q.status);
    const p = paging(q);
    ok(res, { items: rows.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((r) => refundView(w(req), r)), pagination: pagination(p.page, p.pageSize, rows.length) });
  });
  const findRefund = (req: Request) => visibleRefunds(req).find((r) => r.id === req.params.id);
  router.post("/refund-requests/:id/approve", staff, (req, res) => {
    const r = findRefund(req);
    if (!r) return void fail(res, 404, "Refund request not found");
    if (r.status !== "PENDING") return void fail(res, 409, "This request has already been decided.");
    const o = w(req).orders.find((x) => x.id === r.orderId)!;
    if (o.status !== "CANCELLED") return void fail(res, 409, "A refund can only be approved while the order is cancelled.");
    r.status = "APPROVED"; r.decidedById = v(req).user.id; r.decisionAt = Date.now(); r.decisionNote = text(body(req).note) || null;
    logAudit(w(req), "REFUND_APPROVED", `Refund approved for ${o.orderNumber}`, v(req).user.id, o);
    ok(res, refundView(w(req), r), "Approved (demo)");
  });
  router.post("/refund-requests/:id/reject", staff, (req, res) => {
    const r = findRefund(req);
    if (!r) return void fail(res, 404, "Refund request not found");
    if (r.status !== "PENDING") return void fail(res, 409, "This request has already been decided.");
    if (!text(body(req).note)) return void fail(res, 400, "Say why the request is rejected.");
    r.status = "REJECTED"; r.decidedById = v(req).user.id; r.decisionAt = Date.now(); r.decisionNote = text(body(req).note);
    logAudit(w(req), "REFUND_REJECTED", "Refund rejected", v(req).user.id, w(req).orders.find((x) => x.id === r.orderId));
    ok(res, refundView(w(req), r), "Rejected (demo)");
  });
  router.post("/refund-requests/:id/execute", staff, (req, res) => {
    const r = findRefund(req);
    if (!r) return void fail(res, 404, "Refund request not found");
    if (r.status !== "APPROVED") return void fail(res, 409, "Only an approved request can be refunded.");
    if (r.executionStatus === "COMPLETED") return void ok(res, refundView(w(req), r), "Already refunded");
    // simulated gateway: large refunds are declined, so the failure state is visible; nothing real moves either way
    r.executionStatus = r.amount >= 3000 ? "FAILED" : "PROCESSING";
    r.executionAt = Date.now();
    logAudit(w(req), r.executionStatus === "FAILED" ? "REFUND_EXECUTION_FAILED" : "REFUND_EXECUTION_STARTED", `Refund ${r.executionStatus === "FAILED" ? "failed" : "started"} (simulated)`, v(req).user.id, w(req).orders.find((x) => x.id === r.orderId));
    ok(res, refundView(w(req), r), "Refund simulated - no money moved");
  });
  router.post("/refund-requests/:id/refresh-execution", staff, (req, res) => {
    const r = findRefund(req);
    if (!r) return void fail(res, 404, "Refund request not found");
    if (r.executionStatus === "PROCESSING") { r.executionStatus = "COMPLETED"; logAudit(w(req), "REFUND_COMPLETED", "Refund completed (simulated)", v(req).user.id, w(req).orders.find((x) => x.id === r.orderId)); }
    ok(res, refundView(w(req), r), "Status refreshed (demo)");
  });
  router.post("/orders/:id/refund-requests", sellers, (req, res) => {
    const o = findOrder(req);
    if (!o) return void fail(res, 404, "Order not found");
    const amount = Number(body(req).amount);
    const open = w(req).extra.refunds.filter((x) => x.orderId === o.id && x.status !== "REJECTED").reduce((t, x) => t + x.amount, 0);
    if (!(amount > 0) || amount > o.total - open) return void fail(res, 400, `Enter an amount up to ${money(Math.max(o.total - open, 0))}.`);
    if (!text(body(req).reason)) return void fail(res, 400, "A reason is required.");
    const r = { id: demoId(27, ++w(req).extra.counter), orderId: o.id, amount, reason: text(body(req).reason), status: "PENDING" as const, requestedById: v(req).user.id, decidedById: null, decisionAt: null, decisionNote: null, executionStatus: null, executionAt: null, createdAt: Date.now() };
    w(req).extra.refunds.unshift(r);
    logAudit(w(req), "REFUND_REQUESTED", `Refund requested for ${o.orderNumber}`, v(req).user.id, o);
    ok(res, refundView(w(req), r), "Request raised (demo)", 201);
  });

  // ---- Shiprocket shipments (Admin, Manager): list, detail, courier, AWB, pickup, label, tracking - all simulated ---------------------------------------
  const COURIERS = [{ courierId: 1, name: "Demo Express", rate: 62, etd: "2 days", estimatedDays: "2", cod: true, rating: 4.4 }, { courierId: 2, name: "Demo Surface", rate: 41, etd: "4 days", estimatedDays: "4", cod: true, rating: 4.1 }, { courierId: 3, name: "Demo Air (unavailable here)", rate: 95, etd: "1 day", estimatedDays: "1", cod: false, rating: 4.7 }];
  const shipStatus = (o: DemoOrder, s: DemoWorld["extra"]["shipments"][number]) => (o.status === "CANCELLED" ? "CANCELLED" : o.status === "DELIVERED" ? "DELIVERED" : !s.awb ? "CREATED" : !s.pickupAt ? "AWB_ASSIGNED" : o.status === "SHIPPED" ? "IN_TRANSIT" : "PICKUP_SCHEDULED");
  const shipView = (world: DemoWorld, o: DemoOrder, s: DemoWorld["extra"]["shipments"][number]) => {
    const l = leadOf(world, o);
    const status = shipStatus(o, s);
    return { id: shipmentIdOf(o), status, providerStatus: status.replace(/_/g, " ").toLowerCase(), courier: s.courier, awb: s.awb, amount: money(o.total), currency: "INR", paymentMode: o.method === "COD" ? "COD" : "PREPAID", destinationCity: l.location, destinationState: "Maharashtra", destinationPincode: "000000", createdAt: iso(Math.min(o.at + DAY, world.builtAt)), updatedAt: iso(Math.min(s.trackingRefreshedAt ?? o.at + DAY, Date.now())), order: { id: o.id, orderNumber: o.orderNumber, externalNumber: null, source: o.source }, customer: { leadId: l.id, leadNumber: l.leadNumber, name: `${l.firstName} ${l.lastName}`, mobile: l.mobile } };
  };
  const shipPairs = (req: Request) => { const ids = new Map(scoped(req).map((o) => [o.id, o])); return w(req).extra.shipments.flatMap((s) => (ids.has(s.orderId) ? [{ o: ids.get(s.orderId)!, s }] : [])); };
  const findShip = (req: Request) => shipPairs(req).find(({ o }) => shipmentIdOf(o) === req.params.id);
  router.get("/shipments/filter-options", staff, (_req, res) => ok(res, { couriers: COURIERS.map((x) => x.name) }));
  router.get("/shipments", staff, (req, res) => {
    const q = req.query as Record<string, unknown>;
    let rows = shipPairs(req).map(({ o, s }) => ({ o, s, view: shipView(w(req), o, s) }));
    if (text(q.status)) rows = rows.filter((r) => r.view.status === q.status);
    if (text(q.courier)) rows = rows.filter((r) => r.s.courier === q.courier);
    if (text(q.paymentMode)) rows = rows.filter((r) => r.view.paymentMode === q.paymentMode);
    if (text(q.dateFrom)) rows = rows.filter((r) => r.o.at >= Date.parse(String(q.dateFrom)));
    if (text(q.dateTo)) rows = rows.filter((r) => r.o.at <= Date.parse(String(q.dateTo)));
    const s = text(q.search).toLowerCase();
    if (s) rows = rows.filter((r) => `${r.o.orderNumber} ${r.s.awb ?? ""} ${r.view.customer.name} ${r.view.customer.mobile}`.toLowerCase().includes(s));
    rows.sort((a, b) => b.o.at - a.o.at);
    const count = (st: string[]) => rows.filter((r) => st.includes(r.view.status)).length;
    const p = paging(q);
    ok(res, { items: rows.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((r) => r.view), summary: { total: rows.length, pending: count(["CREATED", "AWB_ASSIGNED", "PICKUP_SCHEDULED"]), inTransit: count(["IN_TRANSIT", "SHIPPED"]), outForDelivery: count(["OUT_FOR_DELIVERY"]), delivered: count(["DELIVERED"]), returned: count(["RETURNED"]), cancelled: count(["CANCELLED"]) }, pagination: pagination(p.page, p.pageSize, rows.length) });
  });
  router.get("/shipments/:id", staff, (req, res) => {
    const f = findShip(req);
    if (!f) return void fail(res, 404, "Shipment not found");
    const view = shipView(w(req), f.o, f.s);
    ok(res, { ...view, trackingUrl: f.s.awb ? `https://track.example.invalid/${f.s.awb}` : null, labelUrl: f.s.labelReady ? `https://label.example.invalid/${f.s.awb}.pdf` : null, pickupScheduledAt: f.s.pickupAt ? iso(f.s.pickupAt) : null, expectedDeliveryAt: iso(f.o.at + 4 * DAY), shippedAt: f.s.pickupAt ? iso(f.s.pickupAt) : null, deliveredAt: f.o.status === "DELIVERED" ? iso(f.o.at + 3 * DAY) : null, returnedAt: null, shiprocketOrderId: `demo-sr-${seq(f.o.id)}`, channelOrderId: f.o.orderNumber, destinationAddress1: "12 Demo Street (fictional)", destinationAddress2: null, destinationCountry: "India", customerEmail: leadOf(w(req), f.o).email });
  });
  router.get("/shipments/:id/couriers", staff, (req, res) => (findShip(req) ? ok(res, COURIERS) : fail(res, 404, "Shipment not found")));
  const action = (f: NonNullable<ReturnType<typeof findShip>>, req: Request, extra: Record<string, unknown> = {}) => ({ id: shipmentIdOf(f.o), orderId: f.o.id, status: shipStatus(f.o, f.s), providerStatus: shipStatus(f.o, f.s).toLowerCase(), courier: f.s.courier, awb: f.s.awb, trackingUrl: f.s.awb ? `https://track.example.invalid/${f.s.awb}` : null, labelUrl: f.s.labelReady ? `https://label.example.invalid/${f.s.awb}.pdf` : null, pickupScheduledAt: f.s.pickupAt ? iso(f.s.pickupAt) : null, expectedDeliveryAt: iso(f.o.at + 4 * DAY), shiprocketOrderId: `demo-sr-${seq(f.o.id)}`, ...extra, _by: v(req).user.id });
  router.post("/shipments/:id/assign-awb", staff, (req, res) => {
    const f = findShip(req);
    if (!f) return void fail(res, 404, "Shipment not found");
    const courier = COURIERS.find((x) => x.courierId === Number(body(req).courierId));
    if (!courier) return void fail(res, 400, "Choose a courier.");
    // simulated failure: this courier does not serve the pincode
    if (courier.courierId === 3) return void fail(res, 422, "Simulated: this courier does not serve the delivery pincode. Choose another courier.");
    f.s.awb = f.s.awb ?? `DEMOAWB${seq(f.o.id)}`; f.s.courier = courier.name;
    logAudit(w(req), "SHIPMENT_AWB_ASSIGNED", `AWB assigned for ${f.o.orderNumber} (simulated)`, v(req).user.id, f.o);
    ok(res, action(f, req), "AWB assigned (demo)");
  });
  router.post("/shipments/:id/pickup", staff, (req, res) => {
    const f = findShip(req);
    if (!f) return void fail(res, 404, "Shipment not found");
    if (!f.s.awb) return void fail(res, 409, "Assign a courier and AWB before scheduling a pickup.");
    f.s.pickupAt = Date.now() + DAY;
    logAudit(w(req), "SHIPMENT_PICKUP_SCHEDULED", `Pickup scheduled for ${f.o.orderNumber} (simulated)`, v(req).user.id, f.o);
    ok(res, action(f, req), "Pickup scheduled (demo)");
  });
  router.post("/shipments/:id/label", staff, (req, res) => {
    const f = findShip(req);
    if (!f) return void fail(res, 404, "Shipment not found");
    if (!f.s.awb) return void fail(res, 409, "Assign a courier and AWB before generating a label.");
    f.s.labelReady = true;
    ok(res, action(f, req), "Label generated (demo)");
  });
  router.post("/shipments/:id/refresh-tracking", staff, (req, res) => {
    const f = findShip(req);
    if (!f) return void fail(res, 404, "Shipment not found");
    f.s.trackingRefreshedAt = Date.now();
    ok(res, action(f, req), "Tracking refreshed (demo)");
  });
  router.post("/orders/:id/shipments", staff, (req, res) => {
    const o = findOrder(req);
    if (!o) return void fail(res, 404, "Order not found");
    const weight = Number(body(req).weight);
    if (!(weight > 0)) return void fail(res, 400, "Enter the parcel weight.");
    // simulated failure: heavy parcels are refused by the (fake) courier API
    if (weight > 10) return void fail(res, 422, "Simulated: the courier does not accept parcels above 10 kg.");
    if (o.status === "CANCELLED") return void fail(res, 409, "A cancelled order cannot be shipped.");
    if (w(req).extra.shipments.some((s) => s.orderId === o.id)) return void fail(res, 409, "A shipment already exists for this order.");
    w(req).extra.shipments.unshift({ orderId: o.id, awb: null, courier: null, pickupAt: null, labelReady: false, trackingRefreshedAt: null });
    if (o.status === "CONFIRMED") o.status = "PROCESSING";
    logAudit(w(req), "SHIPMENT_CREATED", `Shipment created for ${o.orderNumber} (simulated)`, v(req).user.id, o);
    ok(res, { id: shipmentIdOf(o), orderId: o.id, status: "CREATED", providerStatus: "created", courier: null, awb: null, trackingUrl: null, labelUrl: null, pickupScheduledAt: null, expectedDeliveryAt: null, shiprocketOrderId: `demo-sr-${seq(o.id)}`, weightKg: money(weight), paymentMethod: o.method === "COD" ? "COD" : "Prepaid", collectOnDelivery: o.method === "COD" ? money(o.total) : "0.00" }, "Shipment created (demo - Shiprocket was not contacted)", 201);
  });
}
