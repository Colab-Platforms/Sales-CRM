// Demo WhatsApp: Inbox (conversations, simulated sending), message history, Templates (create / edit / submit / sync / delete), Campaigns (audience, launch, recipients),
// Automations and the Cloud API configuration screen. NOTHING is sent: a "sent" message is a record in the session, and the connection test is a made-up success. Secrets typed
// into the config form are checked for presence and DROPPED. A fictional number ending in 7 "is not on WhatsApp", so a failed send can be seen.
import type { NextFunction, Request, Response, Router } from "express";
import { DAY, HOUR, demoId, type DemoLead, type DemoWorld } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import * as views from "./demo.views.js";

const text = (v: unknown, max = 1000): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const iso = (ms: number) => new Date(ms).toISOString();
const pagination = (page: number, pageSize: number, totalItems: number) => ({ page, pageSize, totalItems, totalPages: Math.max(1, Math.ceil(totalItems / pageSize)) });
const paging = (q: Record<string, unknown>, size = 20) => ({ page: Math.max(Number(q.page) || 1, 1), pageSize: Math.min(Math.max(Number(q.pageSize) || size, 1), 100) });
const notOnWhatsApp = (l: DemoLead) => l.mobile.endsWith("7");

export interface WaTemplate { id: string; name: string; category: string; language: string; body: string; status: "DRAFT" | "PENDING" | "APPROVED" | "REJECTED" | "DISABLED"; header?: string; footer?: string; rejectionReason: string | null; createdAt: number; updatedAt: number; createdById: string }
export interface WaMsg { id: string; leadId: string; direction: "INBOUND" | "OUTBOUND"; body: string; status: "SENT" | "DELIVERED" | "READ" | "FAILED" | "RECEIVED"; at: number; templateId: string | null; orderId: string | null; errorMessage: string | null; by: string | null; starred: Record<string, boolean>; hidden: Record<string, boolean> }
export interface WaCampaign { id: string; name: string; description: string | null; templateId: string; filters: Record<string, unknown>; status: "DRAFT" | "SCHEDULED" | "RUNNING" | "COMPLETED" | "CANCELLED" | "FAILED"; scheduledAt: number | null; startedAt: number | null; completedAt: number | null; cancelledAt: number | null; failureReason: string | null; createdAt: number; updatedAt: number; createdById: string; recipients: { id: string; leadId: string; status: "PENDING" | "SENT" | "SKIPPED" | "FAILED"; reason: string | null; at: number | null; msg: "SENT" | "DELIVERED" | "READ" | null }[] }
export interface DemoWa {
  config: { phoneNumberId: string; businessAccountId: string; displayPhoneNumber: string | null; businessName: string | null; isActive: boolean; hasAccessToken: boolean; hasAppSecret: boolean; hasVerify: boolean; aiEnabled: boolean; aiModel: string | null; hasGemini: boolean; createdAt: number; updatedAt: number } | null;
  templates: WaTemplate[]; messages: WaMsg[]; campaigns: WaCampaign[];
  automations: Record<string, { enabled: boolean; templateId: string | null; updatedBy: string | null; updatedAt: number | null }>;
  convs: Record<string, { archived: boolean; mode: "AI" | "HUMAN"; assignedTo: string | null; unread: number }>;
}
const AUTOMATIONS = ["ORDER_CONFIRMED", "ORDER_SHIPPED", "ORDER_OUT_FOR_DELIVERY", "ORDER_DELIVERED", "PAYMENT_PENDING", "FOLLOW_UP_DUE"];

function seedWa(world: DemoWorld): DemoWa {
  const now = world.builtAt;
  const admin = world.users.find((u) => u.role === "ADMIN")!;
  const T = (n: number, name: string, category: string, body: string, status: WaTemplate["status"], reason: string | null = null): WaTemplate => ({ id: demoId(36, n), name, category, language: "en", body, status, rejectionReason: reason, createdAt: now - (30 - n) * DAY, updatedAt: now - (10 - n) * DAY, createdById: admin.id });
  const templates = [
    T(1, "demo_order_confirmed", "UTILITY", "Hi {{name}}, your order {{order_number}} is confirmed. Thank you for shopping with us!", "APPROVED"),
    T(2, "demo_payment_link", "UTILITY", "Hi {{name}}, please complete your payment of {{amount}} here: {{link}}", "APPROVED"),
    T(3, "demo_order_shipped", "UTILITY", "Good news {{name}}! Order {{order_number}} has shipped. Track it: {{tracking_link}}", "APPROVED"),
    T(4, "demo_festive_offer", "MARKETING", "Hi {{name}}, our festive sale is live - use code DEMO10 for 10% off.", "APPROVED"),
    T(5, "demo_winback", "MARKETING", "We miss you {{name}}! Here is a little something to welcome you back.", "PENDING"),
    T(6, "demo_promo_blast", "MARKETING", "BUY NOW!!! LIMITED!!! {{name}}", "REJECTED", "The message looks promotional and does not follow the template guidelines (simulated)."),
    T(7, "demo_follow_up", "UTILITY", "Hi {{name}}, just checking in on your enquiry. Can we help with anything?", "DRAFT"),
  ];
  const convs: DemoWa["convs"] = {};
  const messages: WaMsg[] = [];
  const lines = ["Hi, I saw your ad. Is the immunity pack available?", "What is the price for two packs?", "Do you deliver to my city?", "Can I pay cash on delivery?", "Please call me in the evening", "Thanks, I will order soon"];
  const owned = world.leads.filter((l) => l.ownerId).slice(0, 14);
  owned.forEach((l, i) => {
    convs[l.id] = { archived: i === 13, mode: i % 4 === 0 ? "AI" : "HUMAN", assignedTo: l.ownerId, unread: i % 3 === 0 ? 1 + (i % 3) : 0 };
    const count = 3 + (i % 4);
    for (let k = 0; k < count; k++) {
      const inbound = k % 2 === 0;
      messages.push({ id: demoId(37, messages.length + 1), leadId: l.id, direction: inbound ? "INBOUND" : "OUTBOUND", body: inbound ? lines[(i + k) % lines.length]! : `Hello ${l.firstName}, thanks for reaching out! (sample reply)`, status: inbound ? "RECEIVED" : "READ", at: now - (i * 2 + (count - k)) * HOUR, templateId: null, orderId: null, errorMessage: null, by: inbound ? null : l.ownerId, starred: {}, hidden: {} });
    }
  });
  const aut: DemoWa["automations"] = {};
  AUTOMATIONS.forEach((t, i) => (aut[t] = { enabled: i < 3, templateId: i === 0 ? templates[0]!.id : i === 1 ? templates[2]!.id : i === 2 ? templates[2]!.id : null, updatedBy: i < 3 ? admin.id : null, updatedAt: i < 3 ? now - 6 * DAY : null }));
  const mk = (n: number, name: string, status: WaCampaign["status"], tpl: WaTemplate): WaCampaign => {
    const leads = world.leads.filter((_, k) => k % (n + 2) === 0).slice(0, 40 + n * 10);
    const done = status === "COMPLETED";
    return { id: demoId(38, n), name, description: "Fictional campaign", templateId: tpl.id, filters: { hasOrders: n === 1 }, status, scheduledAt: status === "SCHEDULED" ? now + DAY : null, startedAt: done ? now - 5 * DAY : null, completedAt: done ? now - 5 * DAY + HOUR : null, cancelledAt: null, failureReason: null, createdAt: now - 8 * DAY, updatedAt: now - 5 * DAY, createdById: admin.id,
      recipients: done ? leads.map((l, k) => ({ id: demoId(39, n * 1000 + k), leadId: l.id, status: notOnWhatsApp(l) ? "FAILED" : k % 11 === 0 ? "SKIPPED" : "SENT", reason: notOnWhatsApp(l) ? "Simulated: not on WhatsApp" : k % 11 === 0 ? "Opted out" : null, at: now - 5 * DAY, msg: k % 3 === 0 ? "READ" : k % 3 === 1 ? "DELIVERED" : "SENT" })) : [] };
  };
  const campaigns = [mk(1, "Festive Sale blast (demo)", "COMPLETED", templates[3]!), mk(2, "Welcome back (demo)", "DRAFT", templates[3]!), mk(3, "Order updates (demo)", "SCHEDULED", templates[0]!)];
  return { config: { phoneNumberId: "100000000000001", businessAccountId: "200000000000001", displayPhoneNumber: "+910000000000", businessName: "Demo Wellness (fictional)", isActive: true, hasAccessToken: true, hasAppSecret: true, hasVerify: true, aiEnabled: true, aiModel: "gemini-demo", hasGemini: true, createdAt: now - 60 * DAY, updatedAt: now - 20 * DAY }, templates, messages, campaigns, automations: aut, convs };
}

export function registerWhatsApp(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const any3 = roles("ADMIN", "MANAGER", "SALESPERSON");
  const adminOnly = roles("ADMIN");
  const staff = roles("ADMIN", "MANAGER");
  const wa = (req: Request): DemoWa => (w(req).extra.wa ??= seedWa(w(req)));
  const body = (req: Request) => (req.body ?? {}) as Record<string, any>;
  const lead = (req: Request, id = String(req.params.leadId)) => views.findLead(w(req), v(req), id);
  const tplById = (req: Request, id: unknown) => wa(req).templates.find((t) => t.id === id);
  const tplView = (world: DemoWorld, t: WaTemplate, full = false) => { const u = world.users.find((x) => x.id === t.createdById); return { id: t.id, name: t.name, provider: "META", providerTemplateId: t.status === "DRAFT" ? null : `demo-meta-${t.id.slice(-4)}`, externalId: null, category: t.category, language: t.language, body: t.body, variables: [...new Set([...t.body.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!))], components: { ...(t.header ? { header: { type: "TEXT", text: t.header } } : {}), ...(t.footer ? { footer: t.footer } : {}), submission: t.status === "DRAFT" ? undefined : { submittedAt: iso(t.updatedAt), rejectionReason: t.rejectionReason } }, status: t.status, quality: t.status === "APPROVED" ? "GREEN" : null, lastSyncedAt: t.status === "DRAFT" ? null : iso(t.updatedAt), createdBy: u ? { id: u.id, name: u.name } : null, createdAt: iso(t.createdAt), updatedAt: iso(t.updatedAt), ...(full ? { usage: { campaigns: 0, automationConfigs: 0, messages: 0 } } : {}) }; };

  router.get("/whatsapp/status", staff, (_req, res) => ok(res, { configured: true, provider: "Demo (simulated)" }));

  // ---- inbox ---------------------------------------------------------------------------------------------------------------------------------------------
  const msgView = (world: DemoWorld, m: WaMsg, uid: string) => { const l = world.leads.find((x) => x.id === m.leadId); const t = wa0(world).templates.find((x) => x.id === m.templateId); const by = m.by ? world.users.find((u) => u.id === m.by) : undefined; return { id: m.id, provider: "META", direction: m.direction, messageType: m.templateId ? "TEMPLATE" : "TEXT", status: m.status, providerMessageId: `demo-wamid-${m.id.slice(-6)}`, replyToProviderMessageId: null, body: m.body, errorMessage: m.errorMessage, errorCode: m.errorMessage ? "131026" : null, createdAt: iso(m.at), sentAt: m.direction === "OUTBOUND" && m.status !== "FAILED" ? iso(m.at) : null, deliveredAt: m.status === "DELIVERED" || m.status === "READ" ? iso(m.at + 2000) : null, readAt: m.status === "READ" ? iso(m.at + 60_000) : null, failedAt: m.status === "FAILED" ? iso(m.at) : null, receivedAt: m.direction === "INBOUND" ? iso(m.at) : null, customer: l ? { leadId: l.id, leadNumber: l.leadNumber, name: `${l.firstName} ${l.lastName}` } : null, template: t ? { id: t.id, name: t.name } : null, order: null, sentBy: by ? { id: by.id, name: by.name } : null, starred: Boolean(m.starred[uid]), media: null }; };
  const wa0 = (world: DemoWorld): DemoWa => (world.extra.wa ??= seedWa(world));
  const visibleConvs = (req: Request) => { const mine = new Map(views.leadsFor(w(req), v(req)).map((l) => [l.id, l])); return Object.entries(wa(req).convs).filter(([id]) => mine.has(id)).map(([id, cv]) => ({ l: mine.get(id)!, cv })); };
  router.get("/whatsapp/conversations", any3, (req, res) => {
    const q = req.query as Record<string, string>;
    let list = visibleConvs(req).filter(({ cv }) => cv.archived === (q.archived === "true"));
    const s = text(q.search).toLowerCase();
    if (s) list = list.filter(({ l }) => `${l.firstName} ${l.lastName} ${l.mobile}`.toLowerCase().includes(s));
    const rows = list.map(({ l, cv }) => { const msgs = wa(req).messages.filter((m) => m.leadId === l.id && !m.hidden[v(req).user.id]).sort((a, b) => b.at - a.at); const last = msgs[0]; return { l, cv, last }; }).filter((r) => r.last).sort((a, b) => b.last!.at - a.last!.at);
    const p = paging(q);
    ok(res, { items: rows.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map(({ l, cv, last }) => { const asg = cv.assignedTo ? w(req).users.find((u) => u.id === cv.assignedTo) : undefined; return { leadId: l.id, leadNumber: l.leadNumber, name: `${l.firstName} ${l.lastName}`, mobile: l.mobile, lastMessage: { id: last!.id, direction: last!.direction, messageType: "TEXT", status: last!.status, body: last!.body, templateName: null, at: iso(last!.at) }, awaitingReply: last!.direction === "INBOUND", mode: cv.mode, assignedTo: asg ? { id: asg.id, name: asg.name } : null, orderState: "DISCOVERY", unreadCount: cv.unread, archived: cv.archived }; }), unmatched: [], pagination: pagination(p.page, p.pageSize, rows.length) });
  });
  const conv = (req: Request) => { const l = lead(req); return l ? { l, cv: (wa(req).convs[l.id] ??= { archived: false, mode: "HUMAN", assignedTo: l.ownerId, unread: 0 }) } : null; };
  const detail = (req: Request, l: DemoLead, cv: DemoWa["convs"][string]) => { const asg = cv.assignedTo ? w(req).users.find((u) => u.id === cv.assignedTo) : undefined; return { leadId: l.id, provider: "META", mode: cv.mode, assignedTo: asg ? { id: asg.id, name: asg.name } : null, orderState: "DISCOVERY", orderDraft: null, aiSuggestedReply: cv.mode === "AI" ? "Thanks for your interest! Our immunity pack is available. Would you like cash on delivery or a payment link?" : null, lastAiHandoffReason: null, createdOrderId: null, unreadCount: cv.unread, contact: { name: `${l.firstName} ${l.lastName}`, mobile: l.mobile, leadNumber: l.leadNumber }, canCreateOrder: true, createOrderBlockedReason: null, orderLead: { id: l.id, name: `${l.firstName} ${l.lastName}` }, archived: cv.archived }; };
  router.get("/whatsapp/conversations/:leadId", any3, (req, res) => { const c2 = conv(req); return c2 ? ok(res, detail(req, c2.l, c2.cv)) : fail(res, 404, "Conversation not found"); });
  router.get("/whatsapp/conversations/:leadId/capability", any3, (req, res) => { const c2 = conv(req); if (!c2) return void fail(res, 404, "Conversation not found"); const last = wa(req).messages.filter((m) => m.leadId === c2.l.id && m.direction === "INBOUND").sort((a, b) => b.at - a.at)[0]; const open = Boolean(last && Date.now() - last.at < DAY); ok(res, { activeProvider: "META", activeProviderLabel: "WhatsApp Cloud API (demo)", freeText: { allowed: open, reason: open ? null : "SERVICE_WINDOW_CLOSED", message: open ? null : "The 24-hour window is closed. Send an approved template instead." }, serviceWindow: { open, lastInboundAt: last ? iso(last.at) : null, expiresAt: last ? iso(last.at + DAY) : null }, templates: { provider: "META", message: null } }); });
  router.get("/whatsapp/conversations/:leadId/customer", any3, (req, res, next: NextFunction) => { req.url = `/customers/${req.params.leadId}`; (router as unknown as { handle: (a: Request, b: Response, c: NextFunction) => void }).handle(req, res, next); });
  const act = (path: string, fn: (req: Request, c2: NonNullable<ReturnType<typeof conv>>) => unknown, msg: string) => router.post(path, any3, (req, res) => { const c2 = conv(req); if (!c2) return void fail(res, 404, "Conversation not found"); const r = fn(req, c2); ok(res, r === undefined ? null : r, msg); });
  act("/whatsapp/conversations/:leadId/read", (_r, c2) => { c2.cv.unread = 0; }, "Marked read");
  act("/whatsapp/conversations/:leadId/assign", (req, c2) => { const u = w(req).users.find((x) => x.id === body(req).userId && x.role === "SALESPERSON"); if (u) c2.cv.assignedTo = u.id; return detail(req, c2.l, c2.cv); }, "Assigned (demo)");
  act("/whatsapp/conversations/:leadId/handoff", (req, c2) => { c2.cv.mode = "HUMAN"; return detail(req, c2.l, c2.cv); }, "Handed to a person");
  act("/whatsapp/conversations/:leadId/ai-mode", (req, c2) => { c2.cv.mode = "AI"; return detail(req, c2.l, c2.cv); }, "Returned to AI");
  act("/whatsapp/conversations/:leadId/archive", (_r, c2) => { c2.cv.archived = true; return { archived: true }; }, "Archived");
  act("/whatsapp/conversations/:leadId/unarchive", (_r, c2) => { c2.cv.archived = false; return { archived: false }; }, "Restored");
  router.post("/whatsapp/conversations/:leadId/messages", any3, (req, res) => {
    const c2 = conv(req);
    if (!c2) return void fail(res, 404, "Conversation not found");
    const t = text(body(req).text, 4000);
    if (!t) return void fail(res, 400, "Write a message first.");
    const last = wa(req).messages.filter((m) => m.leadId === c2.l.id && m.direction === "INBOUND").sort((a, b) => b.at - a.at)[0];
    if (!last || Date.now() - last.at > DAY) return void fail(res, 409, "The 24-hour window is closed. Send an approved template instead.");
    const failed = notOnWhatsApp(c2.l);
    wa(req).messages.push({ id: demoId(37, wa(req).messages.length + 1 + w(req).extra.counter++), leadId: c2.l.id, direction: "OUTBOUND", body: t, status: failed ? "FAILED" : "SENT", at: Date.now(), templateId: null, orderId: null, errorMessage: failed ? "Simulated: this number is not registered on WhatsApp." : null, by: v(req).user.id, starred: {}, hidden: {} });
    ok(res, null, failed ? "Message failed (simulated)" : "Message recorded - nothing was sent to the customer", 201);
  });
  router.get("/whatsapp/orders/:leadId/draft", any3, (_req, res) => ok(res, { orderState: "DISCOVERY", orderDraft: null }));
  router.post("/whatsapp/orders/:leadId/confirm", any3, (_req, res) => fail(res, 409, "There is no chat order draft. Create the order with the Create Order button."));
  router.get("/whatsapp/catalog/search", any3, (req, res) => { const s = text(req.query.q ?? req.query.search).toLowerCase(); ok(res, w(req).products.filter((p) => !s || p.name.toLowerCase().includes(s)).slice(0, 20).map((p) => ({ productId: p.id, name: p.name, variantId: null, variantName: null, price: p.price.toFixed(2), sku: p.sku }))); });

  // ---- message history -----------------------------------------------------------------------------------------------------------------------------------
  const visibleMsgs = (req: Request) => { const ids = new Set(views.leadsFor(w(req), v(req)).map((l) => l.id)); return wa(req).messages.filter((m) => (v(req).role === "ADMIN" || ids.has(m.leadId)) && !m.hidden[v(req).user.id]); };
  router.get("/whatsapp/messages/starred", any3, (req, res) => ok(res, visibleMsgs(req).filter((m) => m.starred[v(req).user.id] && (!req.query.leadId || m.leadId === req.query.leadId)).map((m) => msgView(w(req), m, v(req).user.id))));
  router.get("/whatsapp/messages", any3, (req, res) => {
    const q = req.query as Record<string, string>;
    let list = visibleMsgs(req);
    if (q.leadId) list = list.filter((m) => m.leadId === q.leadId);
    if (q.direction) list = list.filter((m) => m.direction === q.direction);
    if (q.status) list = list.filter((m) => m.status === q.status);
    if (q.templateId) list = list.filter((m) => m.templateId === q.templateId);
    if (q.orderId) list = list.filter((m) => m.orderId === q.orderId);
    if (text(q.search)) list = list.filter((m) => (m.body ?? "").toLowerCase().includes(text(q.search).toLowerCase()));
    list = list.sort((a, b) => (q.leadId ? a.at - b.at : b.at - a.at));
    const p = paging(q, 50);
    ok(res, { items: list.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((m) => msgView(w(req), m, v(req).user.id)), pagination: pagination(p.page, p.pageSize, list.length) });
  });
  const msgOf = (req: Request) => visibleMsgs(req).find((m) => m.id === req.params.id);
  router.get("/whatsapp/messages/:id", any3, (req, res) => { const m = msgOf(req); return m ? ok(res, msgView(w(req), m, v(req).user.id)) : fail(res, 404, "Message not found"); });
  router.post("/whatsapp/messages/:id/star", any3, (req, res) => { const m = msgOf(req); if (!m) return void fail(res, 404, "Message not found"); m.starred[v(req).user.id] = true; ok(res, { id: m.id, starred: true }); });
  router.delete("/whatsapp/messages/:id/star", any3, (req, res) => { const m = msgOf(req); if (!m) return void fail(res, 404, "Message not found"); delete m.starred[v(req).user.id]; ok(res, { id: m.id, starred: false }); });
  router.post("/whatsapp/messages/:id/delete-for-me", any3, (req, res) => { const m = msgOf(req); if (!m) return void fail(res, 404, "Message not found"); m.hidden[v(req).user.id] = true; ok(res, { id: m.id, hidden: true }); });
  router.post("/whatsapp/messages/bulk/delete-for-me", any3, (req, res) => { const ids = new Set(((body(req).ids ?? []) as string[]).map(String)); let n = 0; for (const m of visibleMsgs(req)) if (ids.has(m.id)) { m.hidden[v(req).user.id] = true; n++; } ok(res, { hidden: n }); });
  router.post("/whatsapp/messages/:id/forward", any3, (req, res) => { const m = msgOf(req); const target = lead(req, String(body(req).targetLeadId)); if (!m || !target) return void fail(res, 404, "Message or customer not found"); const copy: WaMsg = { ...m, id: demoId(37, 5000 + w(req).extra.counter++), leadId: target.id, direction: "OUTBOUND", status: notOnWhatsApp(target) ? "FAILED" : "SENT", at: Date.now(), by: v(req).user.id, starred: {}, hidden: {}, errorMessage: notOnWhatsApp(target) ? "Simulated: not on WhatsApp." : null }; wa(req).messages.push(copy); ok(res, { id: copy.id }, "Forward recorded (demo)", 201); });
  router.post("/whatsapp/messages/template/preview", any3, (req, res) => {
    const t = tplById(req, body(req).templateId), l = lead(req, String(body(req).leadId));
    if (!t || !l) return void fail(res, 404, "Template or customer not found");
    const vars: Record<string, string> = { name: l.firstName, order_number: "DEMO-5000", amount: "₹699.00", link: "https://pay.example.invalid/demo", tracking_link: "https://track.example.invalid/demo", ...(body(req).manualValues ?? {}) };
    const names = [...new Set([...t.body.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!))];
    ok(res, { templateId: t.id, templateName: t.name, provider: "META", language: t.language, resolvedBody: t.body.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => vars[k] ?? `{{${k}}}`), variables: Object.fromEntries(names.map((n) => [n, vars[n] ?? ""])), fields: names.map((n) => ({ name: n, source: ["name", "order_number", "amount"].includes(n) ? "crm" : "manual", value: vars[n] ?? null })) });
  });
  router.post("/whatsapp/messages/template", any3, (req, res) => {
    const t = tplById(req, body(req).templateId), l = lead(req, String(body(req).leadId));
    if (!t || !l) return void fail(res, 404, "Template or customer not found");
    if (t.status !== "APPROVED") return void fail(res, 409, "Only an approved template can be sent.");
    const failed = notOnWhatsApp(l);
    const m: WaMsg = { id: demoId(37, 6000 + w(req).extra.counter++), leadId: l.id, direction: "OUTBOUND", body: t.body.replace(/\{\{name\}\}/g, l.firstName), status: failed ? "FAILED" : "SENT", at: Date.now(), templateId: t.id, orderId: text(body(req).orderId) || null, errorMessage: failed ? "Simulated: this number is not registered on WhatsApp." : null, by: v(req).user.id, starred: {}, hidden: {} };
    wa(req).messages.push(m);
    ok(res, { id: m.id, provider: "META", direction: "OUTBOUND", messageType: "TEMPLATE", status: m.status, providerMessageId: failed ? null : `demo-wamid-${m.id.slice(-6)}`, templateName: t.name, templateId: t.id, orderId: m.orderId, body: m.body, errorMessage: m.errorMessage, createdAt: iso(m.at), sentAt: failed ? null : iso(m.at), deliveredAt: null, readAt: null, failedAt: failed ? iso(m.at) : null, receivedAt: null }, failed ? "Send failed (simulated)" : "Message recorded - nothing was sent to the customer", 201);
  });
  router.post("/whatsapp/send", any3, (_req, res) => fail(res, 410, "Use the conversation or template send."));

  // ---- templates -----------------------------------------------------------------------------------------------------------------------------------------
  router.get("/whatsapp/templates", any3, (req, res) => {
    const q = req.query as Record<string, string>;
    let list = wa(req).templates;
    if (q.status) list = list.filter((t) => t.status === q.status);
    if (q.category) list = list.filter((t) => t.category === q.category);
    if (q.language) list = list.filter((t) => t.language === q.language);
    if (text(q.search)) list = list.filter((t) => `${t.name} ${t.body}`.toLowerCase().includes(text(q.search).toLowerCase()));
    const p = paging(q);
    ok(res, { items: list.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((t) => tplView(w(req), t)), pagination: pagination(p.page, p.pageSize, list.length) });
  });
  router.get("/whatsapp/templates/:id", any3, (req, res) => { const t = tplById(req, req.params.id); return t ? ok(res, tplView(w(req), t, true)) : fail(res, 404, "Template not found"); });
  router.post("/whatsapp/templates/sync", adminOnly, (req, res) => {
    let updated = 0;
    for (const t of wa(req).templates) if (t.status === "PENDING") { t.status = t.name.includes("promo") ? "REJECTED" : "APPROVED"; t.updatedAt = Date.now(); updated++; }
    ok(res, { provider: "META", supported: true, created: 0, updated, unchanged: wa(req).templates.length - updated, disabledMissing: 0, total: wa(req).templates.length }, "Sync simulated (demo - Meta was not contacted)");
  });
  router.post("/whatsapp/templates", adminOnly, (req, res) => {
    const name = text(body(req).name, 80), b = text(body(req).body, 1024);
    if (!/^[a-z][a-z0-9_]{2,60}$/.test(name)) return void fail(res, 400, "Use lowercase letters, numbers and underscores for the template name.");
    if (!b) return void fail(res, 400, "The template body is required.");
    if (wa(req).templates.some((t) => t.name === name && t.language === (text(body(req).language) || "en"))) return void fail(res, 409, "A template with this name and language already exists.");
    const comp = (body(req).components ?? {}) as Record<string, any>;
    const t: WaTemplate = { id: demoId(36, 100 + w(req).extra.counter++), name, category: text(body(req).category, 30) || "UTILITY", language: text(body(req).language, 10) || "en", body: b, header: comp.header?.text, footer: comp.footer, status: "DRAFT", rejectionReason: null, createdAt: Date.now(), updatedAt: Date.now(), createdById: v(req).user.id };
    wa(req).templates.unshift(t);
    ok(res, tplView(w(req), t), "Template saved as a draft (demo)", 201);
  });
  router.patch("/whatsapp/templates/:id", adminOnly, (req, res) => {
    const t = tplById(req, req.params.id);
    if (!t) return void fail(res, 404, "Template not found");
    if (t.status === "PENDING" || t.status === "APPROVED") if (body(req).body !== undefined && body(req).body !== t.body) return void fail(res, 409, "An approved or pending template's text cannot be changed; make a new template.");
    if (text(body(req).body)) t.body = text(body(req).body, 1024);
    if (text(body(req).category)) t.category = text(body(req).category, 30);
    if (body(req).status === "DRAFT" || body(req).status === "DISABLED") t.status = body(req).status;
    t.updatedAt = Date.now();
    ok(res, tplView(w(req), t));
  });
  router.post("/whatsapp/templates/:id/submit", adminOnly, (req, res) => {
    const t = tplById(req, req.params.id);
    if (!t) return void fail(res, 404, "Template not found");
    if (t.status !== "DRAFT" && t.status !== "REJECTED") return void ok(res, { id: t.id, providerTemplateId: `demo-meta-${t.id.slice(-4)}`, status: t.status, alreadySubmitted: true });
    t.status = "PENDING"; t.rejectionReason = null; t.updatedAt = Date.now();
    ok(res, { id: t.id, providerTemplateId: `demo-meta-${t.id.slice(-4)}`, status: "PENDING", alreadySubmitted: false }, "Submitted (demo - use Sync to see the review result)");
  });
  router.delete("/whatsapp/templates/:id", adminOnly, (req, res) => {
    const i = wa(req).templates.findIndex((t) => t.id === req.params.id);
    if (i < 0) return void fail(res, 404, "Template not found");
    const id = wa(req).templates[i]!.id;
    if (wa(req).campaigns.some((cp) => cp.templateId === id) || Object.values(wa(req).automations).some((a) => a.templateId === id)) return void fail(res, 409, "This template is used by a campaign or an automation. Disable it instead.");
    wa(req).templates.splice(i, 1);
    ok(res, { id, deleted: true }, "Template deleted (demo)");
  });

  // ---- automations ---------------------------------------------------------------------------------------------------------------------------------------
  const autoView = (req: Request, type: string) => { const a = wa(req).automations[type]!; const t = a.templateId ? tplById(req, a.templateId) : undefined; const u = a.updatedBy ? w(req).users.find((x) => x.id === a.updatedBy) : undefined; return { automationType: type, enabled: a.enabled, template: t ? { id: t.id, name: t.name, status: t.status } : null, updatedBy: u ? { id: u.id, name: u.name } : null, updatedAt: a.updatedAt ? iso(a.updatedAt) : null }; };
  router.get("/whatsapp/automations", adminOnly, (req, res) => ok(res, AUTOMATIONS.map((t) => autoView(req, t))));
  router.patch("/whatsapp/automations/:type", adminOnly, (req, res) => {
    const a = wa(req).automations[String(req.params.type)];
    if (!a) return void fail(res, 404, "Unknown automation");
    if (body(req).templateId !== undefined) { if (body(req).templateId === null) a.templateId = null; else { const t = tplById(req, body(req).templateId); if (!t || t.status !== "APPROVED") return void fail(res, 400, "Choose an approved template."); a.templateId = t.id; } }
    if (typeof body(req).enabled === "boolean") { if (body(req).enabled && !a.templateId) return void fail(res, 400, "Choose a template before turning this automation on."); a.enabled = body(req).enabled; }
    a.updatedBy = v(req).user.id; a.updatedAt = Date.now();
    ok(res, autoView(req, String(req.params.type)), "Saved (demo - no message will be sent)");
  });

  // ---- cloud configuration (secrets are validated for presence and dropped) -------------------------------------------------------------------------------
  const meta = { webhookUrl: "https://demo.example.invalid/api/webhooks/whatsapp-cloud", defaultAiModel: "gemini-demo" };
  const cfgView = (cf: NonNullable<DemoWa["config"]>) => ({ id: demoId(40, 1), phoneNumberId: cf.phoneNumberId, businessAccountId: cf.businessAccountId, displayPhoneNumber: cf.displayPhoneNumber, businessName: cf.businessName, isActive: cf.isActive, hasAccessToken: cf.hasAccessToken, hasAppSecret: cf.hasAppSecret, hasWebhookVerifyToken: cf.hasVerify, aiEnabled: cf.aiEnabled, aiProvider: "gemini", aiModel: cf.aiModel, hasGeminiApiKey: cf.hasGemini, decryptable: true, createdAt: iso(cf.createdAt), updatedAt: iso(cf.updatedAt) });
  router.get("/whatsapp/cloud-config", adminOnly, (req, res) => ok(res, wa(req).config ? { configured: true, config: cfgView(wa(req).config!), ...meta } : { configured: false, ...meta }));
  router.post("/whatsapp/cloud-config", adminOnly, (req, res) => {
    const b = body(req);
    if (!/^\d{8,20}$/.test(text(b.phoneNumberId, 30)) || !/^\d{8,20}$/.test(text(b.businessAccountId, 30))) return void fail(res, 400, "Enter the numeric Phone Number ID and Business Account ID.");
    const cred = (b.credentials ?? {}) as Record<string, string>;
    const cur = wa(req).config;
    if (!cur && (!text(cred.accessToken) || !text(cred.appSecret) || !text(cred.verifyToken))) return void fail(res, 400, "Access token, app secret and webhook verify token are required for a new configuration.");
    if (cur && b.confirmOverwrite !== true && cur.phoneNumberId !== text(b.phoneNumberId)) return void fail(res, 409, "A configuration already exists. Confirm to overwrite it.");
    wa(req).config = { phoneNumberId: text(b.phoneNumberId, 30), businessAccountId: text(b.businessAccountId, 30), displayPhoneNumber: text(b.displayPhoneNumber, 30) || null, businessName: text(b.businessName, 80) || null, isActive: b.isActive !== false, hasAccessToken: Boolean(text(cred.accessToken)) || Boolean(cur?.hasAccessToken), hasAppSecret: Boolean(text(cred.appSecret)) || Boolean(cur?.hasAppSecret), hasVerify: Boolean(text(cred.verifyToken)) || Boolean(cur?.hasVerify), aiEnabled: Boolean(b.ai?.enabled), aiModel: text(b.ai?.model, 60) || "gemini-demo", hasGemini: Boolean(text(b.ai?.geminiApiKey)) || Boolean(cur?.hasGemini), createdAt: cur?.createdAt ?? Date.now(), updatedAt: Date.now() };
    ok(res, cfgView(wa(req).config!), "Saved (demo - no secret was stored)", 201);
  });
  router.post("/whatsapp/cloud-config/test", adminOnly, (req, res) => { const cf = wa(req).config; ok(res, cf ? { success: true, message: "Simulated connection check passed - Meta was not contacted.", displayPhoneNumber: cf.displayPhoneNumber ?? undefined, verifiedName: cf.businessName ?? undefined, businessAccountName: "Demo Business Account" } : { success: false, message: "Nothing is configured yet." }); });
  router.delete("/whatsapp/cloud-config", adminOnly, (req, res) => { wa(req).config = null; ok(res, null, "Configuration removed (demo)"); });

  // ---- campaigns (list: Admin, Manager; manage: Admin) ---------------------------------------------------------------------------------------------------
  const audience = (req: Request, f: Record<string, any>) => views.leadsFor(w(req), v(req)).filter((l) => (!f.hasOrders || w(req).orders.some((o) => o.leadId === l.id)) && (!f.ownerId || l.ownerId === f.ownerId) && (!text(f.search) || `${l.firstName} ${l.lastName} ${l.mobile}`.toLowerCase().includes(text(f.search).toLowerCase())));
  const stats = (cp: WaCampaign) => { const r = cp.recipients; return { totalRecipients: r.length, sent: r.filter((x) => x.status === "SENT").length, delivered: r.filter((x) => x.msg === "DELIVERED" || x.msg === "READ").length, read: r.filter((x) => x.msg === "READ").length, failed: r.filter((x) => x.status === "FAILED").length, skipped: r.filter((x) => x.status === "SKIPPED").length, pending: r.filter((x) => x.status === "PENDING").length }; };
  const cpView = (req: Request, cp: WaCampaign, full = false) => { const t = tplById(req, cp.templateId); const u = w(req).users.find((x) => x.id === cp.createdById); return { id: cp.id, name: cp.name, description: cp.description, status: cp.status, template: t ? { id: t.id, name: t.name, status: t.status, provider: "META" } : null, createdBy: u ? { id: u.id, name: u.name } : null, scheduledAt: cp.scheduledAt ? iso(cp.scheduledAt) : null, startedAt: cp.startedAt ? iso(cp.startedAt) : null, completedAt: cp.completedAt ? iso(cp.completedAt) : null, cancelledAt: cp.cancelledAt ? iso(cp.cancelledAt) : null, failureReason: cp.failureReason, createdAt: iso(cp.createdAt), updatedAt: iso(cp.updatedAt), stats: stats(cp), ...(full ? { filters: cp.filters } : {}) }; };
  const cp = (req: Request) => wa(req).campaigns.find((x) => x.id === req.params.id);
  router.get("/whatsapp/campaigns", staff, (req, res) => {
    const q = req.query as Record<string, string>;
    let list = [...wa(req).campaigns].sort((a, b) => b.createdAt - a.createdAt);
    if (q.status) list = list.filter((x) => x.status === q.status);
    if (text(q.search)) list = list.filter((x) => x.name.toLowerCase().includes(text(q.search).toLowerCase()));
    if (text(q.createdFrom)) list = list.filter((x) => x.createdAt >= Date.parse(q.createdFrom!));
    if (text(q.createdTo)) list = list.filter((x) => x.createdAt <= Date.parse(q.createdTo!));
    const p = paging(q);
    ok(res, { items: list.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((x) => cpView(req, x)), pagination: pagination(p.page, p.pageSize, list.length) });
  });
  router.post("/whatsapp/campaigns/preview", adminOnly, (req, res) => {
    const list = audience(req, (body(req).filters ?? body(req)) as Record<string, any>);
    const noMobile = list.filter((l) => !l.mobile).length, optedOut = list.filter((l) => Number(l.mobile.slice(-1)) === 3).length;
    ok(res, { count: list.length - noMobile - optedOut, sample: list.slice(0, 5).map((l) => ({ leadId: l.id, leadNumber: l.leadNumber, name: `${l.firstName} ${l.lastName}`, mobile: l.mobile, segment: "NEW", segmentReason: "", orderCount: w(req).orders.filter((o) => o.leadId === l.id).length, totalPaid: "0.00", outstandingAmount: "0.00", lastOrderAt: null, currentOrderStatus: null, currentPaymentStatus: null, currentShipmentStatus: null, owner: null, nbaAction: "GENERAL_FOLLOW_UP", nbaPriority: "MEDIUM", nbaReason: "", aiAgent: null })), excludedNoMobile: noMobile, excludedOptedOut: optedOut });
  });
  router.post("/whatsapp/campaigns", adminOnly, (req, res) => {
    const name = text(body(req).name, 100);
    const t = tplById(req, body(req).templateId);
    if (!name || !t) return void fail(res, 400, "A name and a template are required.");
    const x: WaCampaign = { id: demoId(38, 100 + w(req).extra.counter++), name, description: text(body(req).description, 300) || null, templateId: t.id, filters: (body(req).filters ?? {}) as Record<string, unknown>, status: "DRAFT", scheduledAt: null, startedAt: null, completedAt: null, cancelledAt: null, failureReason: null, createdAt: Date.now(), updatedAt: Date.now(), createdById: v(req).user.id, recipients: [] };
    wa(req).campaigns.unshift(x);
    ok(res, cpView(req, x, true), "Campaign saved as a draft (demo)", 201);
  });
  router.get("/whatsapp/campaigns/:id", staff, (req, res) => { const x = cp(req); return x ? ok(res, cpView(req, x, true)) : fail(res, 404, "Campaign not found"); });
  router.patch("/whatsapp/campaigns/:id", adminOnly, (req, res) => {
    const x = cp(req);
    if (!x) return void fail(res, 404, "Campaign not found");
    if (x.status !== "DRAFT") return void fail(res, 409, "Only a draft campaign can be edited.");
    if (text(body(req).name)) x.name = text(body(req).name, 100);
    if (typeof body(req).description === "string") x.description = text(body(req).description, 300) || null;
    if (body(req).templateId) { const t = tplById(req, body(req).templateId); if (!t) return void fail(res, 400, "Template not found."); x.templateId = t.id; }
    if (body(req).filters) x.filters = body(req).filters;
    x.updatedAt = Date.now();
    ok(res, cpView(req, x, true));
  });
  router.post("/whatsapp/campaigns/:id/launch", adminOnly, (req, res) => {
    const x = cp(req);
    if (!x) return void fail(res, 404, "Campaign not found");
    if (x.status !== "DRAFT") return void fail(res, 409, "Only a draft campaign can be launched.");
    const t = tplById(req, x.templateId);
    if (!t || t.status !== "APPROVED") return void fail(res, 409, "The campaign's template must be approved before launching.");
    const when = text(body(req).scheduledAt) ? Date.parse(String(body(req).scheduledAt)) : null;
    if (when !== null && (!Number.isFinite(when) || when < Date.now() + 60_000)) return void fail(res, 400, "Choose a time at least a minute from now.");
    const list = audience(req, x.filters as Record<string, any>);
    if (!list.length) return void fail(res, 409, "No customers match this audience.");
    x.recipients = list.map((l, k) => ({ id: demoId(39, 10000 + w(req).extra.counter++), leadId: l.id, status: when ? "PENDING" : !l.mobile || Number(l.mobile.slice(-1)) === 3 ? "SKIPPED" : notOnWhatsApp(l) ? "FAILED" : "SENT", reason: when ? null : Number(l.mobile.slice(-1)) === 3 ? "Opted out" : notOnWhatsApp(l) ? "Simulated: not on WhatsApp" : null, at: when ? null : Date.now(), msg: when ? null : k % 3 === 0 ? "READ" : k % 3 === 1 ? "DELIVERED" : "SENT" }));
    x.status = when ? "SCHEDULED" : "COMPLETED"; x.scheduledAt = when; x.startedAt = when ? null : Date.now(); x.completedAt = when ? null : Date.now(); x.updatedAt = Date.now();
    ok(res, cpView(req, x, true), when ? "Scheduled (demo)" : "Campaign run simulated - no message was sent");
  });
  router.post("/whatsapp/campaigns/:id/cancel", adminOnly, (req, res) => {
    const x = cp(req);
    if (!x) return void fail(res, 404, "Campaign not found");
    if (!["DRAFT", "SCHEDULED", "RUNNING"].includes(x.status)) return void fail(res, 409, "This campaign has already finished.");
    x.status = "CANCELLED"; x.cancelledAt = Date.now(); x.updatedAt = Date.now();
    ok(res, cpView(req, x, true), "Cancelled (demo)");
  });
  router.post("/whatsapp/campaigns/:id/duplicate", adminOnly, (req, res) => {
    const x = cp(req);
    if (!x) return void fail(res, 404, "Campaign not found");
    const copy: WaCampaign = { ...x, id: demoId(38, 100 + w(req).extra.counter++), name: `${x.name} (copy)`, status: "DRAFT", scheduledAt: null, startedAt: null, completedAt: null, cancelledAt: null, createdAt: Date.now(), updatedAt: Date.now(), createdById: v(req).user.id, recipients: [] };
    wa(req).campaigns.unshift(copy);
    ok(res, cpView(req, copy, true), "Duplicated (demo)", 201);
  });
  router.get("/whatsapp/campaigns/:id/recipients", staff, (req, res) => {
    const x = cp(req);
    if (!x) return void fail(res, 404, "Campaign not found");
    const q = req.query as Record<string, string>;
    const list = x.recipients.filter((r) => !q.status || r.status === q.status);
    const p = paging(q);
    ok(res, { items: list.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((r) => { const l = w(req).leads.find((z) => z.id === r.leadId)!; return { id: r.id, customer: { leadId: l.id, name: `${l.firstName} ${l.lastName}`, mobile: l.mobile }, status: r.status, failureReason: r.reason, attemptedAt: r.at ? iso(r.at) : null, message: r.msg ? { id: demoId(37, 9000 + Number(r.id.slice(-4))), status: r.msg, body: null, sentAt: r.at ? iso(r.at) : null, deliveredAt: r.msg !== "SENT" && r.at ? iso(r.at + 2000) : null, readAt: r.msg === "READ" && r.at ? iso(r.at + 60_000) : null, failedAt: null, errorMessage: null } : null }; }), pagination: pagination(p.page, p.pageSize, list.length) });
  });
}
