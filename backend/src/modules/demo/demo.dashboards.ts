// Demo Orders Dashboard: Website Orders, Telecaller Performance and Abandoned Checkouts (Admin and Manager, as in the real CRM), with charts and Excel exports,
// all computed from the session's own fictional data.
import type { Request, Router } from "express";
import { DAY, IST_OFFSET, istDay, istMidnight, type DemoOrder, type DemoWorld } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import { sendXlsx, xlsxBuffer } from "./demo.export.js";
import * as views from "./demo.views.js";

const iso = (ms: number) => new Date(ms).toISOString();
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const round2 = (n: number) => Math.round(n * 100) / 100;
const SOLD = new Set(["CONFIRMED", "PROCESSING", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"]);

export interface Period { kind: string; from: string; to: string; start: number; end: number; days: number }

/** The preset or custom range in India time, like the real dashboard (default Yesterday; the range never runs into the future). */
export function resolvePeriod(q: Record<string, unknown>, now: number): Period | { error: string } {
  const today = istDay(now);
  const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
  const kind = text(q.range) || (text(q.from) || text(q.to) ? "custom" : "yesterday");
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
  let from = today, to = today;
  switch (kind) {
    case "today": break;
    case "yesterday": from = to = shift(today, -1); break;
    case "this_week": from = shift(today, -((dow + 6) % 7)); break;
    case "last_7_days": from = shift(today, -6); break;
    case "last_30_days": from = shift(today, -29); break;
    case "this_month": from = `${today.slice(0, 7)}-01`; break;
    case "last_month": { const first = `${today.slice(0, 7)}-01`; to = shift(first, -1); from = `${to.slice(0, 7)}-01`; break; }
    case "custom": {
      from = text(q.from); to = text(q.to);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return { error: "Choose a valid From and To date." };
      if (from > to) return { error: "The From date must be on or before the To date." };
      if (to > today) return { error: "The date range cannot extend into the future." };
      break;
    }
    default: return { error: "Unknown date range." };
  }
  const start = Date.parse(`${from}T00:00:00+05:30`);
  const end = Date.parse(`${to}T00:00:00+05:30`) + DAY;
  return { kind, from, to, start, end, days: Math.round((end - start) / DAY) };
}

const website = (o: DemoOrder) => o.source === "SHOPIFY" || o.source === "WEBSITE";
const mode = (o: DemoOrder) => (o.method === "COD" ? "COD" : "PREPAID");
const fulfil = (o: DemoOrder) => (o.status === "CANCELLED" ? "CANCELLED" : o.status === "DELIVERED" || o.status === "SHIPPED" ? "FULFILLED" : "UNFULFILLED");

function summarize(orders: DemoOrder[]) {
  const live = orders.filter((o) => o.status !== "CANCELLED");
  const sum = (xs: DemoOrder[]) => round2(xs.reduce((s, o) => s + o.total, 0));
  const cancelled = orders.filter((o) => o.status === "CANCELLED");
  return { totalOrders: orders.length, totalValue: sum(live), cod: orders.filter((o) => o.method === "COD").length, prepaid: orders.filter((o) => o.method !== "COD").length, otherPayment: 0, paid: orders.filter((o) => o.paymentStatus === "SUCCESS").length, pendingPayment: orders.filter((o) => o.paymentStatus === "PENDING").length, cancelled: cancelled.length, cancelledValue: sum(cancelled), fulfilled: orders.filter((o) => fulfil(o) === "FULFILLED").length, codRevenue: sum(live.filter((o) => o.method === "COD")), prepaidRevenue: sum(live.filter((o) => o.method !== "COD")), collected: sum(orders.filter((o) => o.paymentStatus === "SUCCESS" && o.status !== "CANCELLED")) };
}
const matchesMetric = (o: DemoOrder, m: string) => (m === "COD" ? o.method === "COD" : m === "PREPAID" ? o.method !== "COD" : m === "PAID" ? o.paymentStatus === "SUCCESS" : m === "PENDING" ? o.paymentStatus === "PENDING" : m === "CANCELLED" ? o.status === "CANCELLED" : m === "FULFILLED" ? fulfil(o) === "FULFILLED" : m === "VALUE" ? o.status !== "CANCELLED" : true);

export function registerDashboards(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const staff = roles("ADMIN", "MANAGER");
  // The Orders list's own download: {ids} = only the ticked rows, {filters} = every order matching the list's filters. Scoped to what the viewer can see.
  router.post("/orders/live/export", staff, async (req, res) => {
    const input = (req.body ?? {}) as { ids?: unknown; filters?: unknown };
    const ids = Array.isArray(input.ids) ? new Set(input.ids.map(String)) : null;
    const filters = !ids && input.filters && typeof input.filters === "object" ? (input.filters as Record<string, unknown>) : null;
    if (!filters && !ids?.size) return void fail(res, 400, "Choose the orders to download.");
    const rows = views.filterOrders(w(req), v(req), (filters ?? {}) as never).filter((o) => !ids || ids.has(o.id)).map((o) => views.mapOrderRow(w(req), o));
    if (!rows.length) return void fail(res, 404, "No orders match this selection.");
    const buffer = await xlsxBuffer("Orders", ["Order number", "Customer", "Lead number", "Salesperson", "Total (INR)", "Payment mode", "Payment status", "Order status", "Fulfilment", "Created at (UTC)"], rows.map((r) => [r.orderNumber, r.customer.name, r.customer.leadNumber, r.salesperson?.name ?? "Website", r.totalAmount, r.paymentMode, r.paymentStatus, r.status, r.fulfillmentStatus, r.createdAt]));
    res.setHeader("X-Export-Missing", "0");
    sendXlsx(res, buffer, "demo-orders.xlsx", rows.length);
  });

  const periodOf = (req: Request, res: Parameters<typeof fail>[0]) => {
    const p = resolvePeriod(req.query as Record<string, unknown>, Date.now());
    if ("error" in p) { fail(res, 400, p.error); return null; }
    return p;
  };
  const inRange = (o: { at: number }, p: Period) => o.at >= p.start && o.at < p.end;

  const rowOf = (world: DemoWorld, o: DemoOrder) => {
    const l = world.leads.find((x) => x.id === o.leadId)!;
    const s = o.sellerId ? world.users.find((u) => u.id === o.sellerId) : undefined;
    return { id: o.id, orderId: `#${o.orderNumber.replace("DEMO-", "")}`, orderNumber: o.orderNumber, orderDate: iso(o.at), customerName: `${l.firstName} ${l.lastName}`, phone: l.mobile, totalAmount: o.total, currency: "INR", paymentMethod: mode(o), paymentStatus: o.paymentStatus, orderStatus: o.status, fulfilmentStatus: fulfil(o), source: o.source, section: website(o) ? "WEBSITE" : "TELECALLER", telecallerName: s?.name ?? null };
  };
  const filterRows = (world: DemoWorld, rows: DemoOrder[], q: Record<string, unknown>) => {
    let out = rows;
    const s = text(q.search).toLowerCase();
    if (s) out = out.filter((o) => { const l = world.leads.find((x) => x.id === o.leadId)!; return `${o.orderNumber} ${l.firstName} ${l.lastName} ${l.mobile}`.toLowerCase().includes(s); });
    if (text(q.paymentStatus)) out = out.filter((o) => (q.paymentStatus === "NO_PAYMENT" ? false : o.paymentStatus === q.paymentStatus));
    if (text(q.fulfilment)) out = out.filter((o) => fulfil(o) === q.fulfilment);
    return out;
  };
  const weblist = (req: Request, p: Period) => views.ordersFor(w(req), v(req)).filter((o) => website(o) && inRange(o, p));

  router.get("/orders-dashboard", staff, (req, res) => {
    const p = periodOf(req, res);
    if (!p) return;
    const world = w(req);
    const q = req.query as Record<string, unknown>;
    const all = views.ordersFor(world, v(req));
    const mine = all.filter((o) => website(o) && inRange(o, p));
    const prev = all.filter((o) => website(o) && o.at >= p.start - p.days * DAY && o.at < p.start);
    const cmp = (cur: number, before: number) => ({ previous: before, changePct: before ? round2(((cur - before) / before) * 100) : null });
    const s = summarize(mine);
    const ps = summarize(prev);
    let details = null;
    if (text(q.metric)) {
      const rows = filterRows(world, mine.filter((o) => matchesMetric(o, String(q.metric))), q).sort((a, b) => b.at - a.at);
      const size = Math.min(Math.max(Number(q.pageSize) || 25, 1), 100);
      const page = Math.max(Number(q.page) || 1, 1);
      details = { metric: q.metric, section: "WEBSITE", sections: { website: mine.filter((o) => matchesMetric(o, String(q.metric))).length, telecaller: all.filter((o) => !website(o) && inRange(o, p)).length, other: 0 }, items: rows.slice((page - 1) * size, page * size).map((o) => rowOf(world, o)), pagination: { page, pageSize: size, totalItems: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / size)) } };
    }
    ok(res, {
      range: { kind: p.kind, from: p.from, to: p.to, timezone: "Asia/Kolkata", days: p.days }, coverage: "FULL", verification: null,
      live: { source: "SHOPIFY_LIVE", fetchedAt: iso(Date.now()), shopifyOrders: mine.length, shopifyCount: mine.length, websiteOrders: mine.length, telecallerExcluded: all.filter((o) => !website(o) && inRange(o, p)).length, pages: 1, warnings: ["Demo data: no Shopify store is connected; these orders are fictional."] },
      comparison: { totalOrders: cmp(s.totalOrders, ps.totalOrders), totalValue: cmp(s.totalValue, ps.totalValue) }, summary: s,
      freshness: { latestWebsiteOrderAt: mine[0] ? iso(Math.max(...mine.map((o) => o.at))) : null, websiteMayBeIncomplete: false, shopifyWebhooksReceived: 0, lastShopifyWebhookAt: null }, details,
    });
  });
  router.get("/orders-dashboard/export", staff, async (req, res) => {
    const p = periodOf(req, res);
    if (!p) return;
    const q = req.query as Record<string, unknown>;
    const rows = filterRows(w(req), weblist(req, p).filter((o) => matchesMetric(o, text(q.metric) || "TOTAL")), q).sort((a, b) => b.at - a.at).map((o) => rowOf(w(req), o));
    const buf = await xlsxBuffer("Orders", ["Order ID", "Order date", "Customer", "Phone", "Total", "Payment method", "Payment status", "Fulfilment", "Order status", "Source"], rows.map((r) => [r.orderId, r.orderDate, r.customerName, r.phone, r.totalAmount, r.paymentMethod, r.paymentStatus, r.fulfilmentStatus, r.orderStatus, r.source]), [["Date range", `${p.from} to ${p.to}`], ["Card clicked", text(q.metric) || "none (all orders)"]]);
    sendXlsx(res, buf, `Orders_Website_${p.from}_to_${p.to}.xlsx`, rows.length);
  });
  router.get("/orders-dashboard/chart", staff, (req, res) => {
    const p = periodOf(req, res);
    if (!p) return;
    const interval = text(req.query.interval) || "daily";
    const mine = weblist(req, p);
    const keyOf = (at: number) => { const d = istDay(at); if (interval === "monthly") return `${d.slice(0, 7)}-01`; if (interval === "weekly") { const dow = new Date(`${d}T00:00:00Z`).getUTCDay(); return new Date(Date.parse(`${d}T00:00:00Z`) - ((dow + 6) % 7) * DAY).toISOString().slice(0, 10); } return d; };
    const keys = new Set<string>();
    for (let t = p.start; t < p.end; t += DAY) keys.add(keyOf(t));
    const buckets = [...keys].map((key) => { const inB = mine.filter((o) => keyOf(o.at) === key); return { key, from: key < p.from ? p.from : key, to: p.to, available: true, partial: false, orders: inB.length, revenue: round2(inB.filter((o) => o.status !== "CANCELLED").reduce((s, o) => s + o.total, 0)) }; });
    ok(res, { range: { kind: p.kind, from: p.from, to: p.to, timezone: "Asia/Kolkata", days: p.days }, interval, coverage: "FULL", verification: null, buckets, totals: { orders: buckets.reduce((s, b) => s + b.orders, 0), revenue: round2(buckets.reduce((s, b) => s + b.revenue, 0)) } });
  });
  router.get("/orders-dashboard/telecaller", staff, (req, res) => {
    const p = periodOf(req, res);
    if (!p) return;
    const world = w(req);
    const q = req.query as Record<string, unknown>;
    let rows = views.ordersFor(world, v(req)).filter((o) => o.source === "SALESPERSON" && inRange(o, p));
    if (text(q.salespersonId)) rows = rows.filter((o) => o.sellerId === q.salespersonId);
    if (text(q.paymentMode) && q.paymentMode !== "ALL") rows = rows.filter((o) => mode(o) === q.paymentMode);
    if (text(q.orderStatus) && q.orderStatus !== "ALL") rows = rows.filter((o) => o.status === q.orderStatus);
    const sold = rows.filter((o) => SOLD.has(o.status));
    const sum = (xs: DemoOrder[]) => round2(xs.reduce((s, o) => s + o.total, 0));
    ok(res, { range: { kind: p.kind, from: p.from, to: p.to, timezone: "Asia/Kolkata", days: p.days }, summary: { totalOrders: sold.length, cod: sold.filter((o) => o.method === "COD").length, prepaid: sold.filter((o) => o.method !== "COD").length, codRevenue: sum(sold.filter((o) => o.method === "COD")), prepaidRevenue: sum(sold.filter((o) => o.method !== "COD")), totalRevenue: sum(sold), paid: sold.filter((o) => o.paymentStatus === "SUCCESS").length, pendingPayment: sold.filter((o) => o.paymentStatus === "PENDING").length, collected: sum(sold.filter((o) => o.paymentStatus === "SUCCESS")), fulfilled: sold.filter((o) => fulfil(o) === "FULFILLED").length, assistedOrders: 0, confirmedOrders: sold.length }, invalidAmounts: 0, salespeople: views.teamFor(world, v(req)).map((u) => ({ id: u.id, name: u.name })) });
  });

  // ---- abandoned checkouts (built from the fictional abandoned carts) -----------------------------------------------------------------------------------------
  const carts = (req: Request, p: Period) => {
    const world = w(req);
    const mineLeads = new Set(views.leadsFor(world, v(req)).map((l) => l.id));
    return world.abandonments.filter((a) => mineLeads.has(a.leadId) && inRange(a, p)).map((a) => {
      const l = world.leads.find((x) => x.id === a.leadId)!;
      const product = world.products[(Number(a.id.slice(-3)) || 0) % world.products.length]!;
      const qty = 1 + (Number(a.id.slice(-2)) % 3);
      const converted = world.orders.find((o) => o.leadId === l.id && o.at >= a.at);
      const owner = l.ownerId ? world.users.find((u) => u.id === l.ownerId) : undefined;
      const followUp: "PENDING" | "DONE" | "RECOVERED" = converted ? "RECOVERED" : l.workingStatus === "NEW" || l.workingStatus === "ASSIGNED" ? "PENDING" : "DONE";
      return { a, l, product, qty, converted, owner, followUp, amount: product.price * qty };
    });
  };
  const abandonedRow = (x: ReturnType<typeof carts>[number]) => ({ id: x.a.id, checkoutDate: iso(x.a.at), customerName: `${x.l.firstName} ${x.l.lastName}`, phone: x.l.mobile, email: x.l.email, amount: x.amount, currency: "INR", itemCount: x.qty, items: [`${x.product.name} x ${x.qty}`], checkoutLink: null, stage: x.converted ? "ORDER_PLACED" : "PAYMENT", status: x.converted ? "RECOVERED" : "ACTIVE", followUp: x.followUp, lastAction: x.followUp === "PENDING" ? null : { type: "CALL", status: "SUCCESS", at: iso(x.a.at + 3_600_000) }, assignedTo: x.owner?.name ?? null, order: x.converted ? { orderNumber: x.converted.orderNumber, mode: mode(x.converted), status: x.converted.status, paymentStatus: x.converted.paymentStatus, amount: x.converted.total, collected: x.converted.paymentStatus === "SUCCESS" ? x.converted.total : 0, telecaller: x.owner?.name ?? null } : null });
  const abandonedMatch = (x: ReturnType<typeof carts>[number], m: string) => (m === "PENDING" ? x.followUp === "PENDING" : m === "DONE" ? x.followUp === "DONE" : m === "RECOVERED" ? x.followUp === "RECOVERED" : m === "CONVERTED" ? Boolean(x.converted) : m === "COD" ? x.converted?.method === "COD" : m === "PREPAID" ? Boolean(x.converted) && x.converted!.method !== "COD" : true);
  router.get("/orders-dashboard/abandoned", staff, (req, res) => {
    const p = periodOf(req, res);
    if (!p) return;
    const q = req.query as Record<string, unknown>;
    const list = carts(req, p);
    const open = list.filter((x) => !x.converted);
    const conv = list.filter((x) => x.converted);
    const rev = (xs: typeof conv) => round2(xs.reduce((s, x) => s + x.converted!.total, 0));
    let details = null;
    if (text(q.metric)) {
      const s = text(q.search).toLowerCase();
      const rows = list.filter((x) => abandonedMatch(x, String(q.metric)) && (!s || `${x.l.firstName} ${x.l.lastName} ${x.l.mobile}`.toLowerCase().includes(s))).sort((a, b) => b.a.at - a.a.at);
      const size = Math.min(Math.max(Number(q.pageSize) || 25, 1), 100);
      const page = Math.max(Number(q.page) || 1, 1);
      details = { metric: q.metric, items: rows.slice((page - 1) * size, page * size).map(abandonedRow), pagination: { page, pageSize: size, totalItems: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / size)) } };
    }
    const byT = new Map<string, { userId: string | null; name: string | null; converted: number; revenue: number }>();
    for (const x of conv) { const k = x.owner?.id ?? "none"; const cur = byT.get(k) ?? { userId: x.owner?.id ?? null, name: x.owner?.name ?? null, converted: 0, revenue: 0 }; cur.converted++; cur.revenue = round2(cur.revenue + x.converted!.total); byT.set(k, cur); }
    ok(res, { range: { kind: p.kind, from: p.from, to: p.to, timezone: "Asia/Kolkata", days: p.days }, coverage: "FULL", comparison: null, summary: { totalAbandoned: open.length, potentialValue: round2(open.reduce((s, x) => s + x.amount, 0)), openCheckouts: open.length, followUpPending: list.filter((x) => x.followUp === "PENDING").length, followUpCompleted: list.filter((x) => x.followUp === "DONE").length, recovered: conv.length, detected: list.length, conversion: { converted: conv.length, conversionRate: list.length ? round2((conv.length / list.length) * 100) : null, revenue: rev(conv), prepaid: { count: conv.filter((x) => x.converted!.method !== "COD").length, revenue: rev(conv.filter((x) => x.converted!.method !== "COD")) }, cod: { count: conv.filter((x) => x.converted!.method === "COD").length, revenue: rev(conv.filter((x) => x.converted!.method === "COD")) }, awaitingPayment: 0, unclassified: 0, byTelecaller: [...byT.values()] }, openWithoutValue: 0, openOtherCurrency: 0 }, source: { name: "Demo checkout feed", paymentModeAvailable: true, latestCheckoutAt: list[0] ? iso(Math.max(...list.map((x) => x.a.at))) : null }, details });
  });
  router.get("/orders-dashboard/abandoned/chart", staff, (req, res) => {
    const p = periodOf(req, res);
    if (!p) return;
    const list = carts(req, p);
    const keys: string[] = [];
    for (let t = p.start; t < p.end; t += DAY) keys.push(istDay(t));
    const buckets = keys.map((key) => { const inB = list.filter((x) => istDay(x.a.at) === key); return { key, from: key, to: key, available: true, partial: false, abandoned: inB.length, openValue: round2(inB.filter((x) => !x.converted).reduce((s, x) => s + x.amount, 0)) }; });
    ok(res, { range: { kind: p.kind, from: p.from, to: p.to, timezone: "Asia/Kolkata", days: p.days }, interval: text(req.query.interval) || "daily", coverage: "FULL", buckets, totals: { abandoned: buckets.reduce((s, b) => s + b.abandoned, 0), openValue: round2(buckets.reduce((s, b) => s + b.openValue, 0)) } });
  });
  router.get("/orders-dashboard/abandoned/export", staff, async (req, res) => {
    const p = periodOf(req, res);
    if (!p) return;
    const q = req.query as Record<string, unknown>;
    const rows = carts(req, p).filter((x) => abandonedMatch(x, text(q.metric) || "TOTAL")).map(abandonedRow);
    const buf = await xlsxBuffer("Abandoned checkouts", ["Checkout date", "Customer", "Phone", "Amount", "Items", "Stage", "Follow-up", "Assigned to"], rows.map((r) => [r.checkoutDate, r.customerName, r.phone, r.amount, r.items.join(", "), r.stage, r.followUp, r.assignedTo]), [["Date range", `${p.from} to ${p.to}`]]);
    sendXlsx(res, buf, `Abandoned_Checkouts_${p.from}_to_${p.to}.xlsx`, rows.length);
  });
  void IST_OFFSET; void istMidnight;
}
