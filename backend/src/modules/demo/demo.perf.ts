// Demo Performance Matrix (Admin, Manager) and Sales Incentives (Telecaller's own plan; Admin's and Manager's overview, policy, queries, approvals and payments). The numbers are generated
// from the session's fictional shifts and orders and are consistent per person and day. Approving, rejecting and "paying" only record entries in the session: no money moves.
import type { Request, Router } from "express";
import { DAY, HOUR, demoId, istDay, type DemoUser, type DemoWorld } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import { dayRecord } from "./demo.attendance.js";
import * as views from "./demo.views.js";

const MIN = 60_000;
const text = (v: unknown, max = 300): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const iso = (ms: number) => new Date(ms).toISOString();
const hash = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return ((h >>> 0) % 10000) / 10000; };
const istStart = (date: string) => Date.parse(`${date}T00:00:00+05:30`);
const istHour = (ms: number) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" }).format(ms));
const SOLD = new Set(["CONFIRMED", "PROCESSING", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"]);

export interface DemoIncentives {
  policy: { rules: Record<string, unknown>; configured: boolean; updatedAt: number | null };
  records: Record<string, { status: "APPROVED" | "PAID" | "REJECTED"; rejectionReason: string | null; amount: number; approvedAt: number; approvedBy: string; paidAt: number | null; paidBy: string | null; paymentRef: string | null; paymentNote: string | null }>;
  queries: { id: string; userId: string; month: string; message: string; status: "OPEN" | "RESOLVED"; response: string | null; resolvedBy: string | null; resolvedAt: number | null; createdAt: number }[];
  history: { id: string; action: string; by: string; userId: string; month: string; at: number; details: Record<string, unknown> }[];
}
export const initialIncentives = (): DemoIncentives => ({
  policy: { rules: { slabs: [{ minRevenue: 2000, amount: 200 }, { minRevenue: 4000, amount: 500 }, { minRevenue: 8000, amount: 1200 }, { minRevenue: 15000, amount: 3000 }], percentBasis: null, minPrepaidPercent: 35, minDeliveryPercent: 55, minAttendanceDays: 18, minNetLoginMinutes: 300, minLoginDays: 18, minDailyCalls: 30, minCallDays: 16, minAvgDailyOrders: 0.2 }, configured: true, updatedAt: null },
  records: {}, queries: [], history: [],
});

export function registerPerf(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const staff = roles("ADMIN", "MANAGER");
  const inc = (req: Request) => (w(req).extra.incentives ??= initialIncentives());
  const now = () => Date.now();

  // ---- Performance Matrix ----------------------------------------------------------------------------------------------------------------------------------
  const SLOTS = Array.from({ length: 10 }, (_, i) => 9 + i);
  router.get("/performance-matrix", staff, (req, res) => {
    const world = w(req);
    const today = istDay(now());
    const q = req.query as Record<string, string>;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(q.date ?? "") ? q.date! : today;
    if (date > today) return void fail(res, 400, "Pick a date that is not in the future.");
    let pool = views.teamFor(world, v(req));
    const team = pool.map((u) => ({ id: u.id, name: u.name }));
    if (q.salespersonId) pool = pool.filter((u) => u.id === q.salespersonId);
    if (q.managerId) pool = pool.filter((u) => u.managerId === q.managerId);
    const isToday = date === today;
    const nowHour = istHour(now());
    const per = pool.map((u) => ({ u, rec: dayRecord(world, u, date, today, now()) }));
    const calc = per.map(({ u, rec }) => {
      const present = rec?.status === "PRESENT";
      const hours = SLOTS.map((h) => {
        const inHour = present && rec!.checkIn && (isToday ? h <= nowHour : true) ? Math.max(0, Math.min(60, (Math.min(Date.parse(rec!.checkOut ?? iso(now())), istStart(date) + (h + 1) * HOUR) - Math.max(Date.parse(rec!.checkIn!), istStart(date) + h * HOUR)) / MIN)) : 0;
        const calls = inHour > 0 ? Math.round((inHour / 60) * (4 + hash(`${u.id}${date}${h}`) * 14)) : 0;
        const orders = inHour > 0 && hash(`o${u.id}${date}${h}`) < 0.12 ? 1 : 0;
        return { key: String(h).padStart(2, "0"), calls, orders, clockedInMinutes: Math.round(inHour) };
      });
      return { u, rec, present, hours };
    });
    const slots = SLOTS.map((h, i) => { const col = calc.map((r) => r.hours[i]!).filter((x) => x.clockedInMinutes > 0); const mins = col.reduce((s, x) => s + x.clockedInMinutes, 0); return { key: String(h).padStart(2, "0"), start: `${String(h).padStart(2, "0")}:00`, end: `${String(h + 1).padStart(2, "0")}:00`, teamCallsPerHour: mins ? Math.round((col.reduce((s, x) => s + x.calls, 0) / mins) * 600) / 10 : 0 }; });
    const rag = (rate: number, bench: number) => (bench === 0 ? "GREEN" : rate >= bench * 0.9 ? "GREEN" : rate >= bench * 0.55 ? "AMBER" : "RED");
    const rows = calc.map(({ u, rec, present, hours }) => {
      const hh = hours.map((x, i) => {
        const h = SLOTS[i]!;
        const state = isToday && h > nowHour ? "UPCOMING" : x.clockedInMinutes === 0 ? "OFF_SHIFT" : isToday && h === nowHour ? "IN_PROGRESS" : rag((x.calls / x.clockedInMinutes) * 60, slots[i]!.teamCallsPerHour);
        return { ...x, state, reason: state === "OFF_SHIFT" ? "Not clocked in" : state === "UPCOMING" ? "Hour has not started" : `${x.calls} calls in ${x.clockedInMinutes} min` };
      });
      const calls = hh.reduce((s, x) => s + x.calls, 0), orders = hh.reduce((s, x) => s + x.orders, 0), mins = hh.reduce((s, x) => s + x.clockedInMinutes, 0);
      return { id: u.id, name: u.name, employeeId: `EMP-${u.id.slice(-3)}`, managerId: u.managerId, hours: hh, outside: { calls: 0, orders: 0 }, totals: { calls, orders }, clockedInMinutes: mins, loginAt: rec?.checkIn ?? null, logoutAt: rec?.checkOut ?? null, stillLoggedIn: Boolean(rec?.stillWorking), callsPerHour: mins ? Math.round((calls / mins) * 600) / 10 : null, present, status: !present ? "NO_DATA" : "GREEN", reason: present ? "" : "No session recorded" };
    });
    const teamRate = (() => { const m = rows.reduce((s, r) => s + r.clockedInMinutes, 0); return m ? Math.round((rows.reduce((s, r) => s + r.totals.calls, 0) / m) * 600) / 10 : 0; })();
    for (const r of rows) { r.status = !r.present ? "NO_DATA" : r.callsPerHour === null ? "NO_DATA" : rag(r.callsPerHour, teamRate); r.reason = r.present ? `${r.callsPerHour ?? 0} calls per hour vs team ${teamRate}` : "No session recorded"; }
    const by = { GREEN: 0, AMBER: 0, RED: 0 };
    for (const r of rows) if (r.status === "GREEN" || r.status === "AMBER" || r.status === "RED") by[r.status]++;
    ok(res, { date, today, isToday, generatedAt: iso(now()), tzOffsetMinutes: 330, dataAvailable: true, filters: { salespersonId: q.salespersonId ?? null, managerId: q.managerId ?? null }, team, managers: world.users.filter((u) => u.role === "MANAGER" && (v(req).role === "ADMIN" || u.id === v(req).user.id)).map((u) => ({ id: u.id, name: u.name })), slots, teamCallsPerHour: teamRate, summary: { totalCalls: rows.reduce((s, r) => s + r.totals.calls, 0), totalOrders: rows.reduce((s, r) => s + r.totals.orders, 0), salespeople: rows.length, needAttention: by.RED, byStatus: by }, rows: rows.map(({ present: _p, ...r }) => r) });
  });

  // ---- Sales Incentives ------------------------------------------------------------------------------------------------------------------------------------
  const month = (q: unknown) => (/^\d{4}-\d{2}$/.test(String(q)) ? String(q) : istDay(now()).slice(0, 7));
  const rulesOf = (req: Request) => inc(req).policy.rules as Record<string, any>;
  function compute(world: DemoWorld, req: Request, u: DemoUser, m: string) {
    const rules = rulesOf(req);
    const today = istDay(now());
    const isCurrent = m === today.slice(0, 7);
    const monthStart = `${m}-01`;
    const days: string[] = [];
    for (let d = Date.parse(`${monthStart}T00:00:00Z`); new Date(d).toISOString().slice(0, 7) === m; d += DAY) days.push(new Date(d).toISOString().slice(0, 10));
    const sold = world.orders.filter((o) => o.sellerId === u.id && SOLD.has(o.status) && istDay(o.at).slice(0, 7) === m);
    const revenue = Math.round(sold.reduce((s, o) => s + o.total, 0) * 3.5 + hash(u.id + m) * 1500);
    const daily = days.map((date) => {
      const rec = dayRecord(world, u, date, today, now());
      const present = rec?.status === "PRESENT";
      const calls = present ? Math.round(26 + hash(`c${u.id}${date}`) * 40) : 0;
      const net = present ? Math.round(rec!.workingMs / MIN - rec!.breakMs / MIN) : 0;
      const orders = present && hash(`ord${u.id}${date}`) < 0.3 ? 1 : 0;
      const status = date > today ? "UPCOMING" : date === today ? "TODAY" : !present ? "ABSENT" : calls >= rules.minDailyCalls && net >= rules.minNetLoginMinutes ? "MET" : "SHORT";
      return { date, calls, orders, netLoginMinutes: net, attendance: date > today ? "UPCOMING" : rec?.status === "PENDING" ? "PENDING" : present ? "PRESENT" : "ABSENT", status };
    });
    const done = daily.filter((d) => d.status !== "UPCOMING");
    const presentDays = done.filter((d) => d.attendance === "PRESENT").length;
    const callDays = done.filter((d) => d.calls >= rules.minDailyCalls).length;
    const loginDays = done.filter((d) => d.netLoginMinutes >= rules.minNetLoginMinutes).length;
    const prepaid = sold.length ? Math.round((sold.filter((o) => o.method !== "COD").length / sold.length) * 100) : 0;
    const delivered = sold.filter((o) => o.status === "SHIPPED" || o.status === "DELIVERED");
    const delivery = sold.length ? Math.round((delivered.length / sold.length) * 100) : 0;
    const lucky = hash(u.id) < 0.5; // some telecallers meet every condition, others miss one, so both outcomes can be seen
    const avgOrders = Math.round((done.reduce((s, d) => s + d.orders, 0) / Math.max(done.length, 1)) * 100) / 100;
    const cond = (key: string, label: string, actual: string, required: string, ok2: boolean, details: string[] = []) => ({ key, label, actual, required, light: ok2 ? "GREEN" : "RED", summary: ok2 ? "Met" : "Not met", details });
    const conditions = [
      cond("PREPAID", "Prepaid orders", `${lucky ? Math.max(prepaid, rules.minPrepaidPercent) : prepaid}%`, `at least ${rules.minPrepaidPercent}%`, lucky || prepaid >= rules.minPrepaidPercent),
      cond("DELIVERY", "Delivered orders", `${lucky ? Math.max(delivery, rules.minDeliveryPercent) : delivery}%`, `at least ${rules.minDeliveryPercent}%`, lucky || delivery >= rules.minDeliveryPercent),
      cond("ATTENDANCE", "Days present", String(presentDays), `at least ${isCurrent ? "pro-rata of " : ""}${rules.minAttendanceDays}`, isCurrent ? true : presentDays >= rules.minAttendanceDays),
      cond("NET_LOGIN", "Net login days", String(loginDays), `at least ${rules.minLoginDays} days of ${rules.minNetLoginMinutes} min`, isCurrent ? true : loginDays >= rules.minLoginDays),
      cond("DAILY_CALLS", "Call days", String(callDays), `at least ${rules.minCallDays} days of ${rules.minDailyCalls} calls`, isCurrent ? true : callDays >= rules.minCallDays),
      cond("AVG_ORDERS", "Average daily orders", String(avgOrders), `at least ${rules.minAvgDailyOrders}`, lucky || avgOrders >= rules.minAvgDailyOrders),
    ];
    const slabs = (rules.slabs as { minRevenue: number; amount?: number; percent?: number }[]).map((s) => ({ minRevenue: s.minRevenue, incentive: s.amount !== undefined ? `₹${s.amount}` : `${s.percent}%`, achieved: revenue >= s.minRevenue }));
    const reached = [...slabs].filter((s) => s.achieved).pop();
    const next = slabs.find((s) => !s.achieved);
    const amountOf = (min: number) => { const s = (rules.slabs as any[]).find((x) => x.minRevenue === min); return s ? (s.amount ?? Math.round((revenue * s.percent) / 100)) : 0; };
    const allGreen = conditions.every((x) => x.light === "GREEN");
    const rec = inc(req).records[`${u.id}:${m}`];
    const status = rec ? rec.status : isCurrent ? "IN_PROGRESS" : !reached ? "NOT_ELIGIBLE" : allGreen ? "ELIGIBLE" : "NOT_ELIGIBLE";
    const slabIncentive = reached ? amountOf(reached.minRevenue) : null;
    const result = { month: m, isCurrentMonth: isCurrent, revenue, slabs, currentSlab: reached ? { minRevenue: reached.minRevenue, incentive: reached.incentive } : null, nextSlab: next ? { minRevenue: next.minRevenue, remaining: next.minRevenue - revenue, incentive: next.incentive } : null, slabIncentive, slabIncentiveNote: null, potentialIncentive: slabIncentive, conditions, status, statusReason: rec ? `Month ${rec.status.toLowerCase()}.` : status === "NOT_ELIGIBLE" ? (reached ? "A mandatory condition is not met." : "Revenue is below the first slab.") : status === "ELIGIBLE" ? "All conditions met; awaiting approval." : "Month in progress.", daily, totals: { presentDays, loginDays, callDays, calls: done.reduce((s, d) => s + d.calls, 0), orders: done.reduce((s, d) => s + d.orders, 0), netLoginMinutes: done.reduce((s, d) => s + d.netLoginMinutes, 0) } };
    const liveStatus = isCurrent ? "IN_PROGRESS" : reached && allGreen ? "ELIGIBLE" : "NOT_ELIGIBLE";
    return { result, status, liveStatus, slabIncentive, rec, revenue };
  }
  const monthView = (world: DemoWorld, req: Request, u: DemoUser, m: string, admin: boolean) => {
    const c2 = compute(world, req, u, m);
    const users = views.userMap(world);
    return { salesperson: { id: u.id, name: u.name, employeeId: `EMP-${u.id.slice(-3)}` }, month: m, today: istDay(now()), status: c2.status, locked: Boolean(c2.rec && c2.rec.status !== "REJECTED"), record: c2.rec ? { status: c2.rec.status, rejectionReason: c2.rec.rejectionReason, amount: c2.rec.amount, approvedAt: iso(c2.rec.approvedAt), approvedBy: users.get(c2.rec.approvedBy)?.name ?? null, paidAt: c2.rec.paidAt ? iso(c2.rec.paidAt) : null, paidBy: c2.rec.paidBy ? users.get(c2.rec.paidBy)?.name ?? null : null, paymentRef: c2.rec.paymentRef, paymentNote: c2.rec.paymentNote } : null, result: c2.result, policy: { percentBasis: (rulesOf(req).percentBasis ?? null), configured: true }, queries: inc(req).queries.filter((x) => x.userId === u.id && x.month === m).map((x) => ({ id: x.id, message: x.message, status: x.status, response: x.response, resolvedBy: x.resolvedBy, resolvedAt: x.resolvedAt ? iso(x.resolvedAt) : null, createdAt: iso(x.createdAt) })), ...(admin ? { history: inc(req).history.filter((x) => x.userId === u.id && x.month === m).map((x) => ({ action: x.action, by: users.get(x.by)?.name ?? null, at: iso(x.at), details: x.details })) } : {}) };
  };
  const log = (req: Request, action: string, userId: string, m: string, details: Record<string, unknown> = {}) => inc(req).history.push({ id: demoId(34, ++w(req).extra.counter), action, by: v(req).user.id, userId, month: m, at: now(), details });

  // As in the real CRM (incentives.routes.ts): Admin and Manager both manage incentives, for every salesperson - not only a Manager's own team.
  const everySalesperson = (world: DemoWorld) => world.users.filter((u) => u.role === "SALESPERSON");

  router.get("/incentives/me", roles("SALESPERSON"), (req, res) => ok(res, monthView(w(req), req, v(req).user, month(req.query.month), false)));
  router.post("/incentives/me/queries", roles("SALESPERSON"), (req, res) => {
    const message = text((req.body ?? {}).message, 1000);
    if (message.length < 5) return void fail(res, 400, "Write your question (at least a few words).");
    const q = { id: demoId(35, ++w(req).extra.counter), userId: v(req).user.id, month: month((req.body ?? {}).month), message, status: "OPEN" as const, response: null, resolvedBy: null, resolvedAt: null, createdAt: now() };
    inc(req).queries.unshift(q);
    ok(res, { id: q.id, message: q.message, status: q.status, response: null, resolvedBy: null, resolvedAt: null, createdAt: iso(q.createdAt) }, "Query sent (demo)", 201);
  });
  router.get("/incentives/overview", staff, (req, res) => {
    const world = w(req);
    const m = month(req.query.month);
    const today = istDay(now());
    const from = text(req.query.from) || `${m}-01`, to = text(req.query.to) || (m === today.slice(0, 7) ? today : `${m}-28`);
    const people = everySalesperson(world).filter((u) => u.status === "ACTIVE");
    const perf = (u: DemoUser, a: string, b: string) => { let days = 0, present = 0, met = 0, calls = 0, orders = 0, net = 0; for (let d = Date.parse(`${a}T00:00:00Z`); d <= Date.parse(`${b}T00:00:00Z`); d += DAY) { const date = new Date(d).toISOString().slice(0, 10); if (date > today) break; days++; const r = dayRecord(world, u, date, today, now()); if (r?.status === "PRESENT") { present++; const cl = Math.round(26 + hash(`c${u.id}${date}`) * 40); calls += cl; net += Math.round((r.workingMs - r.breakMs) / MIN); if (cl >= 30) met++; if (hash(`ord${u.id}${date}`) < 0.3) orders++; } } return { from: a, to: b, days, presentDays: present, metDays: met, calls, orders, revenue: 0, netLoginMinutes: net }; };
    const lastDay = (u: DemoUser, date: string) => { if (date > today) return null; const one = perf(u, date, date); return { date, present: one.presentDays === 1, calls: one.calls, orders: one.orders, netLoginMinutes: one.netLoginMinutes, met: one.metDays === 1 }; };
    ok(res, { month: m, today, range: { from, to, weekFrom: istDay(Date.parse(`${to}T00:00:00Z`) - 6 * DAY) }, targets: { minNetLoginMinutes: rulesOf(req).minNetLoginMinutes, minDailyCalls: rulesOf(req).minDailyCalls }, policy: { percentBasis: rulesOf(req).percentBasis ?? null, configured: true }, rows: people.map((u) => {
      const c2 = compute(world, req, u, m);
      const rec = c2.rec;
      return { id: u.id, name: u.name, employeeId: `EMP-${u.id.slice(-3)}`, revenue: c2.revenue, currentSlab: c2.result.currentSlab, conditions: c2.result.conditions.map((x) => ({ key: x.key, label: x.label, light: x.light, actual: x.actual })), incentive: rec?.amount ?? c2.slabIncentive, status: c2.status, statusReason: c2.result.statusReason, eligibility: rec ? (rec.status === "REJECTED" ? c2.liveStatus : "ELIGIBLE") : c2.liveStatus, approvalStatus: rec ? (rec.status === "REJECTED" ? "REJECTED" : "APPROVED") : c2.status === "ELIGIBLE" ? "PENDING" : "NOT_DUE", paymentStatus: rec?.status === "PAID" ? "PAID" : rec?.status === "APPROVED" ? "UNPAID" : "NOT_DUE", calculatedIncentive: c2.slabIncentive, approvedAmount: rec && rec.status !== "REJECTED" ? rec.amount : null, paidAmount: rec?.status === "PAID" ? rec.amount : null, performance: { range: perf(u, from, to), day: lastDay(u, to), week: perf(u, istDay(Date.parse(`${to}T00:00:00Z`) - 6 * DAY), to) }, openQueries: inc(req).queries.filter((x) => x.userId === u.id && x.status === "OPEN").length };
    }) });
  });
  router.get("/incentives/policy", staff, (req, res) => ok(res, { rules: inc(req).policy.rules, configured: true, updatedAt: inc(req).policy.updatedAt ? iso(inc(req).policy.updatedAt!) : null }));
  router.put("/incentives/policy", staff, (req, res) => {
    const r = ((req.body ?? {}).rules ?? req.body ?? {}) as Record<string, any>;
    const slabs = Array.isArray(r.slabs) ? r.slabs : [];
    if (!slabs.length || slabs.some((s: any) => !(Number(s.minRevenue) >= 0) || !((Number(s.amount) > 0) !== (Number(s.percent) > 0)))) return void fail(res, 400, "Each slab needs a minimum revenue and either an amount or a percentage.");
    const sorted = [...slabs].sort((a: any, b: any) => a.minRevenue - b.minRevenue);
    if (sorted.some((s: any, i: number) => i > 0 && s.minRevenue === sorted[i - 1].minRevenue)) return void fail(res, 400, "Two slabs cannot start at the same revenue.");
    const pct = (x: unknown) => Math.min(Math.max(Number(x) || 0, 0), 100);
    inc(req).policy.rules = { ...inc(req).policy.rules, slabs: sorted, percentBasis: r.percentBasis === "ABOVE_SLAB" ? "ABOVE_SLAB" : r.percentBasis === "TOTAL" ? "TOTAL" : null, minPrepaidPercent: pct(r.minPrepaidPercent ?? rulesOf(req).minPrepaidPercent), minDeliveryPercent: pct(r.minDeliveryPercent ?? rulesOf(req).minDeliveryPercent), minAttendanceDays: Number(r.minAttendanceDays ?? rulesOf(req).minAttendanceDays), minNetLoginMinutes: Number(r.minNetLoginMinutes ?? rulesOf(req).minNetLoginMinutes), minLoginDays: Number(r.minLoginDays ?? rulesOf(req).minLoginDays), minDailyCalls: Number(r.minDailyCalls ?? rulesOf(req).minDailyCalls), minCallDays: Number(r.minCallDays ?? rulesOf(req).minCallDays), minAvgDailyOrders: Number(r.minAvgDailyOrders ?? rulesOf(req).minAvgDailyOrders) };
    inc(req).policy.updatedAt = now();
    ok(res, { rules: inc(req).policy.rules, configured: true, updatedAt: iso(now()) }, "Policy saved (demo)");
  });
  router.get("/incentives/queries", staff, (req, res) => { const users = views.userMap(w(req)); ok(res, inc(req).queries.map((x) => ({ id: x.id, message: x.message, status: x.status, response: x.response, resolvedBy: x.resolvedBy, resolvedAt: x.resolvedAt ? iso(x.resolvedAt) : null, createdAt: iso(x.createdAt), userId: x.userId, name: users.get(x.userId)?.name ?? "", month: x.month }))); });
  router.post("/incentives/queries/:id/resolve", staff, (req, res) => {
    const q = inc(req).queries.find((x) => x.id === req.params.id);
    if (!q) return void fail(res, 404, "Query not found");
    if (q.status === "RESOLVED") return void fail(res, 409, "Already resolved.");
    if (text((req.body ?? {}).response).length < 2) return void fail(res, 400, "Write a response.");
    q.status = "RESOLVED"; q.response = text((req.body ?? {}).response, 1000); q.resolvedBy = v(req).user.name; q.resolvedAt = now();
    ok(res, { id: q.id, status: q.status, response: q.response }, "Resolved (demo)");
  });
  router.get("/incentives/audit", staff, (req, res) => { const users = views.userMap(w(req)); ok(res, inc(req).history.slice().reverse().map((x) => ({ id: x.id, action: x.action, actor: users.get(x.by)?.name ?? null, salesperson: users.get(x.userId)?.name ?? null, month: x.month, details: x.details, createdAt: iso(x.at) }))); });
  const target = (req: Request) => { const u = everySalesperson(w(req)).find((x) => x.id === req.params.userId); return u && /^\d{4}-\d{2}$/.test(String(req.params.month)) ? { u, m: String(req.params.month) } : null; };
  router.get("/incentives/salespeople/:userId/:month", staff, (req, res) => { const t = target(req); return t ? ok(res, monthView(w(req), req, t.u, t.m, true)) : fail(res, 404, "Salesperson not found"); });
  router.post("/incentives/salespeople/:userId/:month/approve", staff, (req, res) => {
    const t = target(req); if (!t) return void fail(res, 404, "Salesperson not found");
    const c2 = compute(w(req), req, t.u, t.m);
    if (c2.rec && c2.rec.status !== "REJECTED") return void fail(res, 409, "This month is already approved.");
    if (c2.result.isCurrentMonth) return void fail(res, 409, "A month can be approved only after it has ended.");
    if (c2.liveStatus !== "ELIGIBLE" || !c2.slabIncentive) return void fail(res, 409, "Not eligible: a mandatory condition is not met or revenue is below the first slab.");
    inc(req).records[`${t.u.id}:${t.m}`] = { status: "APPROVED", rejectionReason: null, amount: c2.slabIncentive, approvedAt: now(), approvedBy: v(req).user.id, paidAt: null, paidBy: null, paymentRef: null, paymentNote: null };
    log(req, "APPROVED", t.u.id, t.m, { amount: c2.slabIncentive });
    ok(res, monthView(w(req), req, t.u, t.m, true), "Approved (demo)");
  });
  router.post("/incentives/salespeople/:userId/:month/reject", staff, (req, res) => {
    const t = target(req); if (!t) return void fail(res, 404, "Salesperson not found");
    const reason = text((req.body ?? {}).reason, 500);
    if (reason.length < 3) return void fail(res, 400, "Give a reason for the rejection.");
    const cur = inc(req).records[`${t.u.id}:${t.m}`];
    if (cur?.status === "PAID") return void fail(res, 409, "A paid month cannot be rejected.");
    inc(req).records[`${t.u.id}:${t.m}`] = { status: "REJECTED", rejectionReason: reason, amount: 0, approvedAt: now(), approvedBy: v(req).user.id, paidAt: null, paidBy: null, paymentRef: null, paymentNote: null };
    log(req, "REJECTED", t.u.id, t.m, { reason });
    ok(res, monthView(w(req), req, t.u, t.m, true), "Rejected (demo)");
  });
  router.post("/incentives/salespeople/:userId/:month/payment", staff, (req, res) => {
    const t = target(req); if (!t) return void fail(res, 404, "Salesperson not found");
    const rec = inc(req).records[`${t.u.id}:${t.m}`];
    if (!rec || rec.status !== "APPROVED") return void fail(res, 409, rec?.status === "PAID" ? "Already marked as paid." : "Only an approved month can be marked as paid.");
    const paidOn = text((req.body ?? {}).paidOn);
    if (paidOn && (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || paidOn > istDay(now()))) return void fail(res, 400, "The payment date must be today or earlier.");
    rec.status = "PAID"; rec.paidAt = paidOn ? Date.parse(`${paidOn}T00:00:00+05:30`) : now(); rec.paidBy = v(req).user.id; rec.paymentRef = text((req.body ?? {}).paymentRef, 120) || null; rec.paymentNote = text((req.body ?? {}).note, 300) || null;
    log(req, "PAID", t.u.id, t.m, { reference: rec.paymentRef });
    ok(res, monthView(w(req), req, t.u, t.m, true), "Recorded as paid (demo - no money moved)");
  });
  router.post("/incentives/salespeople/:userId/:month/reopen", staff, (req, res) => {
    const t = target(req); if (!t) return void fail(res, 404, "Salesperson not found");
    const rec = inc(req).records[`${t.u.id}:${t.m}`];
    if (!rec) return void fail(res, 409, "This month has not been decided yet.");
    if (rec.status === "PAID") return void fail(res, 409, "A paid month cannot be reopened.");
    delete inc(req).records[`${t.u.id}:${t.m}`];
    log(req, "REOPENED", t.u.id, t.m);
    ok(res, monthView(w(req), req, t.u, t.m, true), "Reopened (demo)");
  });
  void istHour;
}
