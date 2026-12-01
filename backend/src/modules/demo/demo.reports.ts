// Demo WhatsApp Report Automation (Admin, Manager): configuration, preview, test send, scheduled runs, delivery tracking and snapshots. The report figures come from the session's fictional
// calls and orders; every "send" is a record - nothing is delivered, and Meta is never contacted. A recipient number ending in 7 "is not on WhatsApp", so a failed delivery can be retried.
import type { Request, Router } from "express";
import { DAY, HOUR, demoId, istDay, type DemoWorld } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import * as views from "./demo.views.js";

const text = (v: unknown, max = 200): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const iso = (ms: number) => new Date(ms).toISOString();
const mask = (p: string) => (p.length > 4 ? `${"*".repeat(p.length - 4)}${p.slice(-2)}${p.slice(-4, -2) ? "" : ""}` : p);
const page = (q: Record<string, unknown>, size = 20) => ({ page: Math.max(Number(q.page) || 1, 1), pageSize: Math.min(Math.max(Number(q.pageSize) || size, 1), 100) });
const pag = (p: number, s: number, n: number) => ({ page: p, pageSize: s, totalItems: n, totalPages: Math.max(1, Math.ceil(n / s)) });

type Part = { status: string; attempts: number; at: number | null; error: string | null };
type Rec = { id: string; name: string | null; phone: string; text: Part; detail: Part; document: Part; repliedAt: number | null };
export interface DemoRun { id: string; kind: "SCHEDULED" | "TEST"; reportDate: string; reportFrom: string; at: number; recipients: Rec[]; values: Record<string, string>; figures: { calls: number; orders: number; revenue: number }; cancelled: boolean }
export interface DemoReports {
  config: { enabled: boolean; recipients: { id: string; name: string | null; phone: string; enabled: boolean }[]; sendTime: string; timezone: string; reportFor: string; dataDate: string | null; templateName: string | null; languageCode: string; options: Record<string, boolean>; includedUserIds: string[]; sendText: boolean; sendExcel: boolean; replyTriggersDetail: boolean; updatedAt: number | null };
  runs: DemoRun[];
  cancelledDates: string[];
}

const okPart = (at: number, status = "READ"): Part => ({ status, attempts: 1, at, error: null });
function seed(world: DemoWorld): DemoReports {
  const now = world.builtAt;
  const recipients = [{ id: demoId(41, 1), name: "Owner (demo)", phone: "+910000000101", enabled: true }, { id: demoId(41, 2), name: "Ops lead (demo)", phone: "+910000000107", enabled: true }];
  const runs: DemoRun[] = [1, 2, 3, 4, 5].map((i) => {
    const day = istDay(now - i * DAY);
    return { id: demoId(42, i), kind: "SCHEDULED" as const, reportDate: day, reportFrom: day, at: now - i * DAY + 2 * HOUR, values: { "1": "Demo Wellness", "2": day, "3": String(120 + i * 7), "4": `₹${(48000 + i * 3100).toLocaleString("en-IN")}`, "5": "Team summary" }, figures: { calls: 320 + i * 11, orders: 14 + i, revenue: 48000 + i * 3100 }, cancelled: false,
      recipients: recipients.map((r) => ({ id: demoId(43, i * 10 + Number(r.id.slice(-1))), name: r.name, phone: r.phone, text: r.phone.endsWith("7") && i === 2 ? { status: "FAILED", attempts: 3, at: now - i * DAY, error: "Simulated: this number is not registered on WhatsApp." } : okPart(now - i * DAY + 2 * HOUR, i === 1 ? "DELIVERED" : "READ"), detail: { status: "SKIPPED", attempts: 0, at: null, error: null }, document: { status: "SKIPPED", attempts: 0, at: null, error: null }, repliedAt: null })) };
  });
  return { config: { enabled: true, recipients, sendTime: "20:00", timezone: "Asia/Kolkata", reportFor: "TODAY", dataDate: null, templateName: "demo_daily_team_report", languageCode: "en", options: { teamSummary: true, calls: true, leads: true, sales: true, followUps: true }, includedUserIds: [], sendText: true, sendExcel: true, replyTriggersDetail: false, updatedAt: now - 9 * DAY }, runs, cancelledDates: [] };
}

export function registerReports(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const staff = roles("ADMIN", "MANAGER");
  const adminOnly = roles("ADMIN");
  const ra = (req: Request): DemoReports => ((w(req).extra as { ra?: DemoReports }).ra ??= seed(w(req)));
  const body = (req: Request) => (req.body ?? {}) as Record<string, any>;
  const partView = (p: Part, canRetry: boolean) => ({ status: p.status, attempts: p.attempts, lastAttemptAt: p.at ? iso(p.at) : null, error: p.error, providerMessageId: p.status === "SKIPPED" || p.status === "FAILED" ? null : `demo-wamid-${p.attempts}`, sentAt: p.at && p.status !== "FAILED" && p.status !== "SKIPPED" ? iso(p.at) : null, deliveredAt: p.status === "DELIVERED" || p.status === "READ" ? iso((p.at ?? 0) + 3000) : null, readAt: p.status === "READ" ? iso((p.at ?? 0) + 90_000) : null, canRetry });
  const recView = (r: Rec) => { const t = partView(r.text, r.text.status === "FAILED"); return { id: r.id, name: r.name, phone: mask(r.phone), status: r.text.status, attempts: r.text.attempts, lastAttemptAt: t.lastAttemptAt, nextAttemptAt: null, error: r.text.error, providerMessageId: t.providerMessageId, sentAt: t.sentAt, deliveredAt: t.deliveredAt, readAt: t.readAt, repliedAt: r.repliedAt ? iso(r.repliedAt) : null, canRetry: t.canRetry, detail: partView(r.detail, false), document: partView(r.document, false) }; };
  const overall = (run: DemoRun) => (run.cancelled ? "CANCELLED" : run.recipients.every((r) => r.text.status === "FAILED") ? "FAILED" : run.recipients.some((r) => r.text.status === "FAILED") ? "PARTIALLY_SENT" : "SENT");
  const runView = (run: DemoRun) => ({ id: run.id, kind: run.kind, reportDate: run.reportDate, reportFrom: run.reportFrom, scheduledFor: iso(run.at), status: overall(run), createdAt: iso(run.at), updatedAt: iso(run.at), recipients: run.recipients.map(recView) });
  const cfgView = (req: Request) => { const cf = ra(req).config; return { id: demoId(41, 99), enabled: cf.enabled, recipients: cf.recipients.map((r) => ({ ...r, phone: mask(r.phone) })), sendTime: cf.sendTime, timezone: cf.timezone, reportFor: cf.reportFor, dataDate: cf.dataDate, templateName: cf.templateName, languageCode: cf.languageCode, options: cf.options, includedUserIds: cf.includedUserIds, sendText: cf.sendText, sendExcel: cf.sendExcel, replyTriggersDetail: cf.replyTriggersDetail, updatedAt: cf.updatedAt ? iso(cf.updatedAt) : null }; };

  router.get("/report-automation/config", staff, (req, res) => ok(res, cfgView(req)));
  router.put("/report-automation/config", staff, (req, res) => {
    const b = body(req), cf = ra(req).config;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text(b.sendTime, 5))) return void fail(res, 400, "Enter the send time as HH:MM.");
    if (!["TODAY", "YESTERDAY", "DATE", "LAST7DAYS"].includes(text(b.reportFor))) return void fail(res, 400, "Choose what the report covers.");
    if (b.reportFor === "DATE" && !/^\d{4}-\d{2}-\d{2}$/.test(text(b.dataDate, 10))) return void fail(res, 400, "Choose the date the report covers.");
    const incoming = Array.isArray(b.recipients) ? b.recipients : [];
    if (incoming.some((r: any) => !/^\+?\d{8,15}$/.test(text(r.phone, 20)))) return void fail(res, 400, "Every recipient needs a valid phone number.");
    if (incoming.length > 10) return void fail(res, 400, "At most 10 recipients.");
    if (b.enabled && !incoming.some((r: any) => r.enabled !== false)) return void fail(res, 400, "Add at least one enabled recipient before turning the report on.");
    cf.recipients = incoming.map((r: any, i: number) => ({ id: demoId(41, 200 + i + Number(w(req).extra.counter++)), name: text(r.name, 60) || null, phone: text(r.phone, 20), enabled: r.enabled !== false }));
    Object.assign(cf, { enabled: Boolean(b.enabled), sendTime: text(b.sendTime, 5), reportFor: text(b.reportFor), dataDate: b.reportFor === "DATE" ? text(b.dataDate, 10) : null, templateName: text(b.templateName, 80) || cf.templateName, languageCode: text(b.languageCode, 10) || "en", options: { teamSummary: Boolean(b.options?.teamSummary), calls: Boolean(b.options?.calls), leads: Boolean(b.options?.leads), sales: Boolean(b.options?.sales), followUps: Boolean(b.options?.followUps) }, includedUserIds: Array.isArray(b.includedUserIds) ? b.includedUserIds.map(String) : [], sendText: b.sendText !== false, sendExcel: Boolean(b.sendExcel), replyTriggersDetail: Boolean(b.replyTriggersDetail), updatedAt: Date.now() });
    ok(res, cfgView(req), "Saved (demo - no report will be sent)");
  });
  router.put("/report-automation/enabled", staff, (req, res) => { const cf = ra(req).config; if (body(req).enabled && !cf.recipients.some((r) => r.enabled)) return void fail(res, 400, "Add an enabled recipient first."); cf.enabled = body(req).enabled === true; ok(res, null, cf.enabled ? "Turned on (demo)" : "Turned off (demo)"); });

  const figures = (req: Request, from: string, to: string) => {
    const world = w(req);
    const team = views.teamFor(world, v(req));
    const a = views.analytics(world, v(req), { from, to, tzOffsetMinutes: 330 }) as ReturnType<typeof views.analytics> & { salespeople: any[] };
    return { team, a, people: a.salespeople.filter((p: any) => !ra(req).config.includedUserIds.length || ra(req).config.includedUserIds.includes(p.id)).map((p: any) => ({ id: p.id, name: p.name, leads: p.leads, contacted: p.contacted, interested: p.interested, converted: p.converted, conversionPct: p.leads ? Math.round((p.converted / p.leads) * 1000) / 10 : null, calls: p.calls, connected: p.connected, talkTimeSec: p.talkTimeSec, orders: p.orders, revenue: p.revenue, cancelledOrders: 0, pendingFollowUps: world.tasks.filter((t) => t.userId === p.id && !t.done).length })) };
  };
  router.get("/report-automation/preview", staff, (req, res) => {
    const cf = ra(req).config;
    const today = istDay(Date.now());
    const date = /^\d{4}-\d{2}-\d{2}$/.test(text(req.query.date, 10)) ? text(req.query.date, 10) : cf.reportFor === "YESTERDAY" ? istDay(Date.now() - DAY) : cf.reportFor === "DATE" && cf.dataDate ? cf.dataDate : today;
    const from = cf.reportFor === "LAST7DAYS" ? istDay(Date.parse(`${date}T00:00:00Z`) - 7 * DAY) : date;
    const { team, people } = figures(req, from, date);
    const sum = (k: string) => people.reduce((s: number, p: any) => s + (p[k] ?? 0), 0);
    const t = { leads: sum("leads"), contacted: sum("contacted"), interested: sum("interested"), converted: sum("converted"), conversionPct: sum("leads") ? Math.round((sum("converted") / sum("leads")) * 1000) / 10 : null, calls: sum("calls"), connected: sum("connected"), talkTimeSec: sum("talkTimeSec"), orders: sum("orders"), revenue: sum("revenue"), cancelledOrders: 0, pendingFollowUps: sum("pendingFollowUps"), telecallers: people.length };
    const lines = [`Daily team report - ${date}`, `Calls: ${t.calls} (${t.connected} connected)`, `Orders: ${t.orders}, revenue ₹${Math.round(t.revenue).toLocaleString("en-IN")}`, ...people.slice(0, 8).map((p: any) => `• ${p.name}: ${p.calls} calls, ${p.orders} orders`)];
    ok(res, { reportDate: date, reportFrom: from, periodLabel: from === date ? date : `${from} to ${date}`, timezone: "Asia/Kolkata", offsetMinutes: 330, options: cf.options, text: lines.join("\n"), whatsappText: lines.join(" | "), truncated: false, data: { scope: team.map((u) => ({ id: u.id, name: u.name })), people, team: t } });
  });
  router.post("/report-automation/test-send", staff, (req, res) => {
    if (body(req).confirm !== true) return void fail(res, 400, "Confirm the test send first.");
    const cf = ra(req).config;
    const ids = Array.isArray(body(req).recipientIds) ? body(req).recipientIds.map(String) : null;
    const chosen = cf.recipients.filter((r) => r.enabled && (!ids || ids.includes(r.id)));
    if (!chosen.length) return void fail(res, 400, "Add an enabled recipient first.");
    const day = istDay(Date.now());
    const { people } = figures(req, day, day);
    const now = Date.now();
    const run: DemoRun = { id: demoId(42, 100 + w(req).extra.counter++), kind: "TEST", reportDate: day, reportFrom: day, at: now, values: { "1": "Demo Wellness", "2": day, "3": String(people.reduce((s: number, p: any) => s + p.calls, 0)), "4": `₹${Math.round(people.reduce((s: number, p: any) => s + p.revenue, 0)).toLocaleString("en-IN")}`, "5": "Team summary" }, figures: { calls: people.reduce((s: number, p: any) => s + p.calls, 0), orders: people.reduce((s: number, p: any) => s + p.orders, 0), revenue: people.reduce((s: number, p: any) => s + p.revenue, 0) }, cancelled: false,
      recipients: chosen.map((r) => ({ id: demoId(43, 500 + w(req).extra.counter++), name: r.name, phone: r.phone, text: r.phone.endsWith("7") ? { status: "FAILED", attempts: 1, at: now, error: "Simulated: this number is not registered on WhatsApp." } : okPart(now, "SENT"), detail: { status: cf.replyTriggersDetail ? "WAITING_FOR_REPLY" : cf.sendText ? "SKIPPED" : "SKIPPED", attempts: 0, at: null, error: null }, document: { status: "SKIPPED", attempts: 0, at: null, error: null }, repliedAt: null })) };
    ra(req).runs.unshift(run);
    ok(res, runView(run), "Test send simulated - nothing was delivered", 201);
  });
  router.post("/report-automation/deliveries/:id/retry", staff, (req, res) => {
    for (const run of ra(req).runs) { const r = run.recipients.find((x) => x.id === req.params.id); if (r) { if (r.text.status !== "FAILED") return void fail(res, 409, "Only a failed delivery can be retried."); r.text = r.phone.endsWith("7") ? { status: "FAILED", attempts: r.text.attempts + 1, at: Date.now(), error: "Simulated: this number is still not registered on WhatsApp." } : okPart(Date.now(), "SENT"); return void ok(res, recView(r), r.text.status === "FAILED" ? "Retry failed (simulated)" : "Retried (demo)"); } }
    fail(res, 404, "Delivery not found");
  });
  router.delete("/report-automation/deliveries/:id", adminOnly, (req, res) => { const i = ra(req).runs.findIndex((r) => r.id === req.params.id); if (i < 0) return void fail(res, 404, "Run not found"); ra(req).runs.splice(i, 1); ok(res, null, "Deleted (demo)"); });
  router.get("/report-automation/deliveries", staff, (req, res) => {
    const q = req.query as Record<string, string>;
    let list = [...ra(req).runs].sort((a, b) => b.at - a.at);
    if (q.status) list = list.filter((r) => (q.status === "SENT" ? overall(r) === "SENT" : q.status === "FAILED" ? overall(r) === "FAILED" || overall(r) === "PARTIALLY_SENT" : q.status === "CANCELLED" ? r.cancelled : false));
    if (q.date) list = list.filter((r) => r.reportDate === q.date);
    const p = page(q);
    ok(res, { items: list.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map(runView), pagination: pag(p.page, p.pageSize, list.length) });
  });
  router.get("/report-automation/tracking", staff, (req, res) => { const list = [...ra(req).runs].sort((a, b) => b.at - a.at); const run = list.find((r) => r.id === req.query.runId) ?? list[0]; ok(res, { runs: list.map((r) => ({ id: r.id, kind: r.kind, reportDate: r.reportDate, reportFrom: r.reportFrom, scheduledFor: iso(r.at) })), run: run ? runView(run) : null }); });
  router.get("/report-automation/snapshots", staff, (req, res) => {
    const p = page(req.query as Record<string, unknown>, 10);
    const list = [...ra(req).runs].sort((a, b) => b.at - a.at);
    ok(res, { items: list.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((r) => ({ id: demoId(44, Number(r.id.slice(-4))), runId: r.id, kind: r.kind, reportDate: r.reportDate, reportFrom: r.reportFrom, timezone: "Asia/Kolkata", templateName: ra(req).config.templateName, generatedAt: iso(r.at), values: r.values, figures: { shopify: null, website: { totalOrders: r.figures.orders, totalRevenue: r.figures.revenue, codOrders: Math.round(r.figures.orders * 0.55), prepaidOrders: Math.round(r.figures.orders * 0.45) }, abandoned: null }, runStatus: overall(r), deliveries: r.recipients.map((x) => ({ name: x.name, phone: mask(x.phone), status: x.text.status, providerMessageId: null, sentAt: x.text.at ? iso(x.text.at) : null, deliveredAt: null, readAt: null, error: x.text.error })) })), pagination: pag(p.page, p.pageSize, list.length) });
  });
  router.get("/report-automation/scheduled", staff, (req, res) => {
    const cf = ra(req).config;
    const [hh, mm] = cf.sendTime.split(":").map(Number) as [number, number];
    const row = (day: string, r: { name: string | null; phone: string }, status: string, label: string, cancel: boolean, runId?: string) => ({ key: `${day}-${r.phone}`, scheduledAt: new Date(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+05:30`).toISOString(), timezone: cf.timezone, dataFrom: day, dataTo: day, recipientName: r.name, recipientPhone: mask(r.phone), templateName: cf.templateName, languageCode: cf.languageCode, formats: ["NOTIFICATION"], status, statusLabel: label, occurrenceDate: day, canCancel: cancel, ...(runId ? { runId, canDelete: true, deleteBlockedReason: null, sentAny: true } : {}) });
    const today = istDay(Date.now());
    const upcoming = cf.enabled ? [0, 1, 2, 3].map((i) => istDay(Date.now() + i * DAY)).filter((d) => d > today || Date.parse(`${d}T${cf.sendTime}:00+05:30`) > Date.now()).filter((d) => !ra(req).cancelledDates.includes(d)).flatMap((d) => cf.recipients.filter((r) => r.enabled).map((r) => row(d, r, "SCHEDULED", "Scheduled", v(req).role === "ADMIN"))) : [];
    const recent = [...ra(req).runs].sort((a, b) => b.at - a.at).slice(0, 8).flatMap((run) => run.recipients.map((r) => ({ ...row(run.reportDate, r, run.cancelled ? "CANCELLED" : r.text.status === "FAILED" ? "FAILED" : "SENT", r.text.status === "FAILED" ? "Failed" : "Sent", false, run.id), kind: run.kind })));
    ok(res, { timezone: cf.timezone, enabled: cf.enabled, recurring: cf.enabled ? { sendTime: cf.sendTime, timezone: cf.timezone, reportFor: cf.reportFor, dataDate: cf.dataDate } : null, oneTimeSupported: false, cancelSupported: true, upcoming, cancelledUpcoming: ra(req).cancelledDates.map((d) => ({ runId: demoId(42, 900 + Number(d.slice(-2))), scheduledAt: new Date(`${d}T${cf.sendTime}:00+05:30`).toISOString(), timezone: cf.timezone, dataFrom: d, dataTo: d, cancelledAt: iso(Date.now()), cancelledBy: v(req).user.name })), recent, reason: cf.enabled ? null : "The report is turned off." });
  });
  router.post("/report-automation/scheduled/cancel", adminOnly, (req, res) => { const d = text(body(req).occurrenceDate, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return void fail(res, 400, "Choose the occurrence to cancel."); if (!ra(req).cancelledDates.includes(d)) ra(req).cancelledDates.push(d); ok(res, { runId: demoId(42, 900 + Number(d.slice(-2))) }, "That day's report is cancelled (demo)"); });
  router.get("/report-automation/status", staff, (req, res) => {
    const cf = ra(req).config;
    const last = [...ra(req).runs].filter((r) => r.kind === "SCHEDULED").sort((a, b) => b.at - a.at)[0];
    const next = new Date(`${istDay(Date.now())}T${cf.sendTime}:00+05:30`).getTime();
    ok(res, { scheduler: { lastTickAt: iso(Date.now() - 20_000), lastSource: "demo", lastError: null, running: true, secondsSinceLastTick: 20 }, whatsapp: { metaConfigured: true, envProviderConfigured: false, templates: [{ name: "demo_daily_team_report", provider: "META", language: "en", status: "APPROVED" }, { name: "demo_daily_summary", provider: "META", language: "en", status: "APPROVED" }], unusableTemplates: [] }, externalCronConfigured: false, nextRun: { at: cf.enabled ? iso(next > Date.now() ? next : next + DAY) : null, dueNow: false, reason: cf.enabled ? null : "The report is turned off." }, lastScheduled: last ? runView(last) : null, requiredTemplate: "demo_daily_team_report", summaryTemplate: { name: "demo_daily_summary", state: "READY", status: "APPROVED", language: "en", provider: "META", reason: "Ready (demo)", selected: cf.templateName === "demo_daily_summary", mapping: [{ position: 1, variable: "store", meaning: "Store name" }, { position: 2, variable: "date", meaning: "Report date" }, { position: 3, variable: "orders", meaning: "Total orders" }, { position: 4, variable: "revenue", meaning: "Total revenue" }, { position: 5, variable: "summary", meaning: "Short summary" }] }, selectedTemplate: cf.templateName ? { name: cf.templateName, language: cf.languageCode, usable: true, reason: null, sends: "REPORT_TEXT" } : null });
  });
  router.get("/report-automation/templates/approved", adminOnly, (_req, res) => ok(res, [{ name: "demo_daily_team_report", language: "en", category: "UTILITY", variables: ["1", "2", "3", "4", "5"], alreadyAdded: true, compatible: true, incompatibleReason: null }, { name: "demo_daily_summary", language: "en", category: "UTILITY", variables: ["1", "2", "3", "4", "5"], alreadyAdded: true, compatible: true, incompatibleReason: null }, { name: "demo_unrelated_promo", language: "en", category: "MARKETING", variables: ["1"], alreadyAdded: false, compatible: false, incompatibleReason: "The variables do not match the report (simulated)." }]));
  router.post("/report-automation/templates/add", adminOnly, (req, res) => { const n = text(body(req).name, 80); if (n === "demo_unrelated_promo") return void fail(res, 409, "This template cannot be used for the report (simulated)."); ok(res, { alreadyAdded: true, name: n, language: text(body(req).language, 10) || "en" }, "Added (demo)"); });
  void HOUR;
}
