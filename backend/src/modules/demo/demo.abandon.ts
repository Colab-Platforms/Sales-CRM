// Demo Abandoned Leads (list, detail, recovery actions, assignment, auto-assign switches) and Call Recordings (list, summary, filters). Built from the session's fictional
// abandoned carts and calls. Recovery "calls" and "WhatsApp" are records only: nothing is dialled or sent. Recordings are listed with their details, but no audio exists in the demo.
import type { Request, Router } from "express";
import { DAY, HOUR, demoId, istDay, istMidnight, type DemoWorld, type WorkingStatus, WORKING_STATUSES } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import * as views from "./demo.views.js";
import { registerRecordingExports } from "./demo.recording-exports.js";

const text = (v: unknown, max = 200): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const iso = (ms: number) => new Date(ms).toISOString();
const money = (n: number) => n.toFixed(2);
const pagination = (page: number, pageSize: number, totalItems: number) => ({ page, pageSize, totalItems, totalPages: Math.max(1, Math.ceil(totalItems / pageSize)) });
const paging = (q: Record<string, unknown>, size = 20) => ({ page: Math.max(Number(q.page) || 1, 1), pageSize: Math.min(Math.max(Number(q.pageSize) || size, 1), 200) });
type Action = { id: string; type: "CALL" | "CALLBACK" | "CONTINUE_ORDER"; status: "PENDING" | "IN_PROGRESS" | "SUCCESS" | "FAILED"; notes: string | null; createdAt: number; completedAt: number | null; by: string };

export function registerAbandon(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const view3 = roles("ADMIN", "MANAGER", "SALESPERSON");
  const assigners = roles("ADMIN", "MANAGER");
  const body = (req: Request) => (req.body ?? {}) as Record<string, any>;
  const actions = (world: DemoWorld, id: string): Action[] => ((world.extra.recoveries ??= {})[id] ??= []) as Action[];

  const rows = (req: Request) => {
    const world = w(req);
    const mine = new Set(views.leadsFor(world, v(req)).map((l) => l.id));
    return world.abandonments.filter((a) => mine.has(a.leadId)).map((a) => {
      const l = world.leads.find((x) => x.id === a.leadId)!;
      const product = world.products[(Number(a.id.slice(-3)) || 0) % world.products.length]!;
      const qty = 1 + (Number(a.id.slice(-2)) % 3);
      const acts = actions(world, a.id);
      const converted = world.orders.some((o) => o.leadId === l.id && o.at >= a.at);
      const status = converted || acts.some((x) => x.type === "CONTINUE_ORDER" && x.status === "SUCCESS") ? "RECOVERED" : acts.length || (l.workingStatus !== "NEW" && l.workingStatus !== "ASSIGNED") ? "IN_PROGRESS" : Date.now() - a.at > 20 * DAY ? "EXPIRED" : "ACTIVE";
      return { a, l, product, qty, acts, status, value: product.price * qty };
    });
  };
  type Row = ReturnType<typeof rows>[number];

  const listItem = (world: DemoWorld, r: Row) => {
    const users = views.userMap(world);
    const owner = r.l.ownerId ? users.get(r.l.ownerId) : undefined;
    const manager = r.l.managerId ? users.get(r.l.managerId) : undefined;
    const calls = world.calls.filter((x) => x.leadId === r.l.id);
    const lastAct = r.acts[r.acts.length - 1];
    return {
      id: r.a.id, type: "CHECKOUT", status: r.status, detectedAt: iso(r.a.at), recoveredAt: r.status === "RECOVERED" ? iso(r.a.at + 4 * HOUR) : null, priorityScore: r.value > 1000 ? "80" : "40", priorityReason: r.value > 1000 ? "High cart value" : null, summary: null,
      cartSnapshot: { cartValue: money(r.value), currency: "INR", itemCount: r.qty, itemNames: [r.product.name], items: [{ productId: r.product.id, variantId: null, sku: r.product.sku, name: r.product.name, quantity: r.qty }], stage: "PAYMENT", checkoutUrl: null },
      lead: { id: r.l.id, leadNumber: r.l.leadNumber, firstName: r.l.firstName, lastName: r.l.lastName, name: `${r.l.firstName} ${r.l.lastName}`, mobile: r.l.mobile, email: r.l.email, workingStatus: r.l.workingStatus, assignedManager: manager ? { id: manager.id, name: manager.name } : null, owner: owner ? { id: owner.id, name: owner.name } : null, calls: views.leadCalls(world, r.l.id).slice(0, 3), callAttempts: calls.length, callBreakdown: { successful: calls.filter((x) => x.status === "COMPLETED").length, failed: calls.filter((x) => x.status !== "COMPLETED").length, ringing: 0 }, tasks: world.tasks.filter((t) => t.leadId === r.l.id && !t.done).slice(0, 1).map((t) => ({ id: t.id, type: t.type, scheduledAt: iso(t.scheduledAt) })), aiAgent: null },
      source: world.sources.find((s) => s.id === r.l.sourceId) ?? null,
      latestRecoveryAction: lastAct ? { type: lastAct.type, status: lastAct.status, createdAt: iso(lastAct.createdAt) } : null,
    };
  };
  const filtered = (req: Request): Row[] => {
    const world = w(req);
    const q = req.query as Record<string, string>;
    const today = istMidnight(Date.now());
    let out = rows(req);
    if (text(q.search)) { const s = text(q.search).toLowerCase(); out = out.filter((r) => `${r.l.firstName} ${r.l.lastName} ${r.l.mobile} ${r.l.leadNumber}`.toLowerCase().includes(s)); }
    if (text(q.status)) out = out.filter((r) => r.status === q.status);
    if (q.dateRange === "today") out = out.filter((r) => r.a.at >= today);
    else if (q.dateRange === "yesterday") out = out.filter((r) => r.a.at >= today - DAY && r.a.at < today);
    if (text(q.dateFrom)) out = out.filter((r) => r.a.at >= Date.parse(q.dateFrom!));
    if (text(q.dateTo)) out = out.filter((r) => r.a.at <= Date.parse(q.dateTo!));
    if (q.assignment === "UNASSIGNED" || q.assignment === "UNASSIGNED_TELECALLER") out = out.filter((r) => !r.l.ownerId);
    if (q.assignment === "ASSIGNED_TO_MANAGER") out = out.filter((r) => r.l.managerId && !r.l.ownerId);
    if (q.assignment === "ASSIGNED_TO_SALESPERSON") out = out.filter((r) => r.l.ownerId);
    if (text(q.managerId)) out = out.filter((r) => r.l.managerId === q.managerId);
    if (text(q.salespersonId)) out = out.filter((r) => r.l.ownerId === q.salespersonId);
    if (text(q.workingStatus)) out = out.filter((r) => r.l.workingStatus === q.workingStatus);
    if (text(q.lead)) out = out.filter((r) => `${r.l.firstName} ${r.l.lastName} ${r.l.leadNumber}`.toLowerCase().includes(text(q.lead).toLowerCase()));
    if (text(q.contact)) out = out.filter((r) => `${r.l.mobile} ${r.l.email}`.toLowerCase().includes(text(q.contact).toLowerCase()));
    if (text(q.assignee)) out = out.filter((r) => (r.l.ownerId ? world.users.find((u) => u.id === r.l.ownerId)?.name ?? "" : "").toLowerCase().includes(text(q.assignee).toLowerCase()));
    if (text(q.valueMin)) out = out.filter((r) => r.value >= Number(q.valueMin));
    if (text(q.valueMax)) out = out.filter((r) => r.value <= Number(q.valueMax));
    if (text(q.lastAction)) out = out.filter((r) => (q.lastAction === "NONE" ? r.acts.length === 0 : r.acts[r.acts.length - 1]?.type === q.lastAction));
    if (text(q.items)) { const keys = q.items!.split(",").map(decodeURIComponent); out = out.filter((r) => keys.includes(`p:${r.product.id}|${r.product.name}`)); }
    if (q.bucket === "TODAY") out = out.filter((r) => r.a.at >= today);
    return out.sort((a, b) => b.a.at - a.a.at);
  };

  router.get("/abandonments", view3, (req, res) => {
    const world = w(req);
    const all = filtered(req);
    const p = paging(req.query as Record<string, unknown>);
    const count = (s: string) => all.filter((r) => r.status === s).length;
    ok(res, { items: all.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((r) => listItem(world, r)), summary: { total: all.length, active: count("ACTIVE"), inProgress: count("IN_PROGRESS"), recovered: count("RECOVERED"), notRecovered: count("NOT_RECOVERED"), expired: count("EXPIRED") }, pagination: pagination(p.page, p.pageSize, all.length) });
  });
  router.get("/abandonments/items", view3, (req, res) => {
    const by = new Map<string, { key: string; name: string; sku: string | null; count: number }>();
    for (const r of rows(req)) { const key = `p:${r.product.id}|${r.product.name}`; const cur = by.get(key) ?? { key, name: r.product.name, sku: r.product.sku, count: 0 }; cur.count++; by.set(key, cur); }
    ok(res, { items: [...by.values()].sort((a, b) => b.count - a.count) });
  });
  router.get("/abandonments/ids", view3, (req, res) => {
    const all = filtered(req);
    ok(res, { ids: all.slice(0, 2000).map((r) => r.a.id), total: all.length, capped: all.length > 2000, labels: all.slice(0, 2000).map((r) => ({ id: r.a.id, name: `${r.l.firstName} ${r.l.lastName}`, leadNumber: r.l.leadNumber })) });
  });
  router.get("/abandonments/telecallers", assigners, (req, res) => ok(res, { telecallers: views.teamFor(w(req), v(req)).map((u) => ({ id: u.id, name: u.name, groupName: w(req).extra.groups.find((g) => g.memberIds.includes(u.id))?.name ?? null })) }));

  const detail = (world: DemoWorld, r: Row) => {
    const users = views.userMap(world);
    const earlier = world.orders.filter((o) => o.leadId === r.l.id);
    return { ...listItem(world, r), reference: { referenceType: "CHECKOUT", referenceId: `demo-cart-${r.a.id.slice(-4)}` }, recoveryActions: r.acts.map((x) => ({ id: x.id, type: x.type, status: x.status, notes: x.notes, createdAt: iso(x.createdAt), completedAt: x.completedAt ? iso(x.completedAt) : null, performedBy: { id: x.by, name: users.get(x.by)?.name ?? "Demo user" } })),
      addresses: { shipping: { name: `${r.l.firstName} ${r.l.lastName}`, phone: r.l.mobile, line1: "12 Demo Street (fictional)", line2: null, landmark: null, city: r.l.location || "Pune", state: "Maharashtra", pincode: "411001", country: "India", formatted: `12 Demo Street (fictional), ${r.l.location || "Pune"}, Maharashtra 411001` }, billing: null, source: "CHECKOUT", leadLocation: r.l.location },
      previousOrders: { total: earlier.length, items: earlier.map((o) => ({ id: o.id, orderNumber: o.orderNumber, externalNumber: null, createdAt: iso(o.at), totalAmount: money(o.total), currency: "INR", status: o.status, paymentMode: o.method === "COD" ? "COD" : "PREPAID", paymentStatus: o.paymentStatus, fulfillmentStatus: null, origin: "CRM", inCrm: true })), shopify: "NOT_CONFIGURED" } };
  };
  const one = (req: Request) => rows(req).find((r) => r.a.id === req.params.id);
  router.get("/abandonments/by-lead/:leadId", view3, (req, res) => { const r = rows(req).filter((x) => x.l.id === req.params.leadId).sort((a, b) => b.a.at - a.a.at)[0]; ok(res, r ? detail(w(req), r) : null); });
  router.get("/abandonments/:id/order-prefill", view3, (req, res) => {
    const r = one(req);
    if (!r) return void fail(res, 404, "Abandoned lead not found");
    ok(res, { abandonmentId: r.a.id, leadId: r.l.id, dataFrom: "saved_cart", sourceName: "Demo checkout feed", capturedAt: iso(r.a.at), stale: false, refreshSupported: false, currency: "INR", customer: { name: `${r.l.firstName} ${r.l.lastName}`, phone: r.l.mobile, email: r.l.email }, addressKind: "shipping", address: { name: `${r.l.firstName} ${r.l.lastName}`, phone: r.l.mobile, line1: "12 Demo Street (fictional)", line2: null, landmark: null, city: r.l.location || "Pune", state: "Maharashtra", pincode: "411001", country: "India", company: null }, lines: [{ key: `p:${r.product.id}`, productId: r.product.id, variantId: null, matched: true, name: r.product.name, variantTitle: null, sku: r.product.sku, imageUrl: null, quantity: r.qty, websiteUnitPrice: money(r.product.price) }], totals: { total: money(r.value), shipping: null, tax: null, discount: null, discountCodes: [] }, notes: [] });
  });
  router.post("/abandonments/:id/recovery-actions", view3, (req, res) => {
    const r = one(req);
    if (!r) return void fail(res, 404, "Abandoned lead not found");
    const type = text(body(req).type);
    if (!["CALL", "CALLBACK", "CONTINUE_ORDER"].includes(type)) return void fail(res, 400, "Choose a recovery action.");
    const status = ["PENDING", "IN_PROGRESS", "SUCCESS", "FAILED"].includes(text(body(req).status)) ? text(body(req).status) : "SUCCESS";
    // recorded only: no call is placed and no message is sent
    actions(w(req), r.a.id).push({ id: demoId(33, ++w(req).extra.counter), type: type as Action["type"], status: status as Action["status"], notes: text(body(req).notes, 500) || null, createdAt: Date.now(), completedAt: status === "SUCCESS" || status === "FAILED" ? Date.now() : null, by: v(req).user.id });
    ok(res, detail(w(req), rows(req).find((x) => x.a.id === r.a.id)!), "Recorded (demo - nothing was dialled or sent)", 201);
  });

  // ---- bulk actions & auto-assign switches -------------------------------------------------------------------------------------------------------------------
  const picked = (req: Request) => { const ids = new Set(((body(req).abandonmentIds ?? []) as string[]).map(String)); return rows(req).filter((r) => ids.has(r.a.id)); };
  router.post("/abandonments/bulk/assign-manager", roles("ADMIN"), (req, res) => {
    const world = w(req);
    const targets = (body(req).method === "ROUND_ROBIN" ? (body(req).managerIds ?? []) : [body(req).managerId]).filter((id: string) => world.users.some((u) => u.id === id && u.role === "MANAGER"));
    const list = picked(req);
    if (!targets.length || !list.length) return void fail(res, 400, "Choose leads and a manager.");
    list.forEach((r, i) => { r.l.managerId = targets[i % targets.length]; r.l.ownerId = null; });
    ok(res, { assignedCount: list.length }, `${list.length} assigned (demo)`);
  });
  router.post("/abandonments/bulk/assign-salesperson", assigners, (req, res) => {
    const world = w(req);
    const team = new Set(views.teamFor(world, v(req)).map((u) => u.id));
    const list = picked(req);
    const per = new Map<string, { assigned: number; unchanged: number }>();
    const give = (r: Row, uid: string) => { const cur = per.get(uid) ?? { assigned: 0, unchanged: 0 }; if (!team.has(uid)) return; if (r.l.ownerId === uid) cur.unchanged++; else { const o = world.users.find((u) => u.id === uid)!; r.l.ownerId = uid; r.l.managerId = o.managerId; if (r.l.workingStatus === "NEW") r.l.workingStatus = "ASSIGNED"; cur.assigned++; } per.set(uid, cur); };
    if (Array.isArray(body(req).assignments)) for (const a of body(req).assignments as { abandonmentId: string; salespersonId: string }[]) { const r = list.find((x) => x.a.id === a.abandonmentId); if (r) give(r, a.salespersonId); }
    else { const ids = (body(req).method === "ROUND_ROBIN" ? body(req).salespersonIds ?? [] : [body(req).salespersonId]).filter((x: string) => team.has(x)); if (!ids.length) return void fail(res, 400, "Choose a telecaller from your team."); list.forEach((r, i) => give(r, ids[i % ids.length])); }
    const total = [...per.values()].reduce((s, x) => s + x.assigned, 0);
    ok(res, { assignedCount: total, unchangedCount: [...per.values()].reduce((s, x) => s + x.unchanged, 0), selectedCount: list.length, perSalesperson: [...per].map(([id, x]) => ({ salespersonId: id, name: world.users.find((u) => u.id === id)?.name ?? "", assignedCount: x.assigned, unchangedCount: x.unchanged })) }, `${total} assigned (demo)`);
  });
  router.post("/abandonments/bulk/update-lead-status", assigners, (req, res) => {
    const st = body(req).workingStatus as WorkingStatus;
    if (!(WORKING_STATUSES as string[]).includes(st)) return void fail(res, 400, "Choose a status.");
    if ((st === "CALL_BACK" || st === "FOLLOW_UP") && !Number.isFinite(Date.parse(body(req).followUpAt))) return void fail(res, 400, "Choose when to follow up.");
    const list = picked(req);
    for (const r of list) { r.l.workingStatus = st; r.l.updatedAt = Date.now(); }
    ok(res, { updatedCount: list.length }, `${list.length} updated (demo)`);
  });
  router.get("/abandonments/auto-assign/manager-config", roles("ADMIN"), (req, res) => ok(res, { enabled: w(req).extra.autoAssign.managerEnabled, managerIds: w(req).extra.autoAssign.managerIds }));
  router.patch("/abandonments/auto-assign/manager-config", roles("ADMIN"), (req, res) => { const a = w(req).extra.autoAssign; if (typeof body(req).enabled === "boolean") a.managerEnabled = body(req).enabled; if (Array.isArray(body(req).managerIds)) a.managerIds = body(req).managerIds.map(String); ok(res, { enabled: a.managerEnabled, managerIds: a.managerIds }, "Saved (demo)"); });
  router.get("/abandonments/auto-assign/salesperson-config", assigners, (req, res) => ok(res, { enabled: w(req).extra.autoAssign.salespersonEnabled[v(req).user.id] ?? false }));
  router.patch("/abandonments/auto-assign/salesperson-config", assigners, (req, res) => { w(req).extra.autoAssign.salespersonEnabled[v(req).user.id] = body(req).enabled === true; ok(res, { enabled: body(req).enabled === true }, "Saved (demo)"); });
  router.post("/abandonments/auto-assign/redistribute-absent", assigners, (req, res) => {
    const team = views.teamFor(w(req), v(req));
    const shifts = w(req).extra.shifts;
    const present = team.filter((u) => shifts[u.id] && !shifts[u.id]!.endedAt);
    const absent = team.filter((u) => !present.includes(u));
    const movable = absent.reduce((s, u) => s + w(req).leads.filter((l) => l.ownerId === u.id && (l.workingStatus === "NEW" || l.workingStatus === "ASSIGNED")).length, 0);
    const confirmed = body(req).confirm === true;
    if (confirmed && present.length) { let i = 0; for (const u of absent) for (const l of w(req).leads) if (l.ownerId === u.id && (l.workingStatus === "NEW" || l.workingStatus === "ASSIGNED")) { const t = present[i++ % present.length]!; l.ownerId = t.id; l.managerId = t.managerId; } }
    ok(res, { confirmed, present: present.map((u) => ({ userId: u.id, name: u.name })), absent: absent.map((u) => ({ userId: u.id, name: u.name, leads: w(req).leads.filter((l) => l.ownerId === u.id && (l.workingStatus === "NEW" || l.workingStatus === "ASSIGNED")).length })), movable, plan: present.map((u) => ({ userId: u.id, name: u.name, leads: Math.floor(movable / Math.max(present.length, 1)) })) });
  });
  router.get("/abandonments/ingestion/status", assigners, (req, res) => {
    const n = w(req).abandonments.length;
    ok(res, { period: "today", timezone: "Asia/Kolkata", now: iso(Date.now()), lastReceivedAt: iso(Date.now() - 7 * 60_000), lastProcessedAt: iso(Date.now() - 7 * 60_000), lastFailedAt: iso(Date.now() - 5 * HOUR), secondsSinceLastReceived: 420, received: { events: n, distinctCarts: n }, byStatus: { processed: n - 2, ignoredNoContact: 1, failed: 1, pending: 0 }, failed: { retryable: 1, exhausted: 0 }, processedAfterRetry: 2, carts: { received: n, saved: n - 2, notSaved: 1, ignoredNoContact: 1 }, latency: { providerToReceipt: { samples: n, p50: 1, p90: 3, max: 9 }, receiptToSaved: { samples: n, p50: 1, p90: 2, max: 6 } }, backlog: { pending: 0, retryable: 1, exhausted7d: 0, oldestPendingAgeSeconds: null }, process: { since: iso(Date.now() - 2 * DAY), received: n, duplicates: 3, unauthorized: 0, invalidBody: 0, notConfigured: 0, unusableNoContact: 1, processed: n - 2, failedAttempts: 1, exhausted: 0, autoAssignFailed: 0, recoveredByReconcile: 1 }, lastReconcile: { at: iso(Date.now() - 3 * HOUR), examined: 12, recovered: 1, failedAgain: 0, skipped: 11 } });
  });
  router.post("/abandonments/ingestion/reconcile", assigners, (_req, res) => ok(res, { at: iso(Date.now()), examined: 12, recovered: 1, failedAgain: 0, skipped: 11, remaining: 0, timedOut: false }, "Re-check simulated (demo)"));

  // ---- call recordings (Admin, Manager): every recorded call, filtered and summarised. No audio exists in the demo. -------------------------------------------------
  const recs = (req: Request) => {
    const world = w(req);
    const q = req.query as Record<string, string>;
    const mine = new Map(views.leadsFor(world, v(req)).map((l) => [l.id, l]));
    const abandonedLeads = new Set(world.abandonments.map((a) => a.leadId));
    let out = world.calls.filter((x) => x.status === "COMPLETED" && x.durationSeconds > 0 && mine.has(x.leadId)).map((x) => ({ x, l: mine.get(x.leadId)! }));
    const from = text(q.from) ? Date.parse(`${q.from}T00:00:00+05:30`) : 0, to = text(q.to) ? Date.parse(`${q.to}T00:00:00+05:30`) + DAY : Infinity;
    out = out.filter(({ x }) => x.at >= from && x.at < to);
    if (text(q.telecallerIds)) { const ids = q.telecallerIds!.split(","); out = out.filter(({ x }) => ids.includes(x.agentId)); }
    if (text(q.customer)) out = out.filter(({ l }) => `${l.firstName} ${l.lastName}`.toLowerCase().includes(q.customer!.toLowerCase()));
    if (text(q.mobile)) out = out.filter(({ l }) => l.mobile.includes(q.mobile!));
    if (text(q.statuses)) { const s = q.statuses!.split(","); out = out.filter(({ l }) => s.includes(l.workingStatus)); }
    if (text(q.minDuration)) out = out.filter(({ x }) => x.durationSeconds >= Number(q.minDuration));
    if (text(q.maxDuration)) out = out.filter(({ x }) => x.durationSeconds <= Number(q.maxDuration));
    if (text(q.leadId)) out = out.filter(({ l }) => l.id === q.leadId);
    if (q.leadType === "abandoned") out = out.filter(({ l }) => abandonedLeads.has(l.id));
    if (q.leadType === "regular") out = out.filter(({ l }) => !abandonedLeads.has(l.id));
    return out.sort((a, b) => (q.sort === "oldest" ? a.x.at - b.x.at : b.x.at - a.x.at));
  };
  router.get("/abandonments/call-recordings/options", assigners, (req, res) => ok(res, { telecallers: views.teamFor(w(req), v(req)).map((u) => ({ id: u.id, name: u.name })), outcomes: [{ value: "status:COMPLETED", label: "Connected" }], leadStatuses: WORKING_STATUSES.map((s) => ({ value: s, label: s.replace(/_/g, " ").toLowerCase().replace(/^./, (ch) => ch.toUpperCase()) })) }));
  router.get("/abandonments/call-recordings/summary", assigners, (req, res) => { const list = recs(req); const total = list.reduce((s, r) => s + r.x.durationSeconds, 0); ok(res, { totalRecordings: list.length, totalDurationSeconds: total, averageDurationSeconds: list.length ? Math.round(total / list.length) : 0, telecallers: new Set(list.map((r) => r.x.agentId)).size, todayRecordings: list.filter((r) => istDay(r.x.at) === istDay(Date.now())).length }); });
  router.get("/abandonments/call-recordings", assigners, (req, res) => {
    const world = w(req);
    const list = recs(req);
    const p = paging(req.query as Record<string, unknown>);
    const users = views.userMap(world);
    const abandoned = new Map(world.abandonments.map((a) => [a.leadId, a.id]));
    ok(res, { items: list.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map(({ x, l }) => ({ callId: x.id, callAt: iso(x.at), leadId: l.id, abandonmentId: abandoned.get(l.id) ?? null, leadNumber: l.leadNumber, customerName: `${l.firstName} ${l.lastName}`, mobile: l.mobile, telecaller: { id: x.agentId, name: users.get(x.agentId)?.name ?? "" }, products: [world.products[Number(l.id.slice(-2)) % world.products.length]!.name], leadStatus: l.workingStatus, outcome: x.outcome?.name ?? "Connected", durationSeconds: x.durationSeconds, playUrl: null, unavailableReason: "Demo: no audio is stored for fictional calls." })), pagination: pagination(p.page, p.pageSize, list.length) });
  });
  // Excel exports of both screens: each source returns the viewer's own filtered rows, the row id first
  const asQuery = (req: Request, query: Record<string, string>) => Object.create(req, { query: { value: query } }) as Request;
  registerRecordingExports(router, c, {
    leads: (req, query) => ({
      headers: ["id", "Lead number", "Name", "Mobile", "Product", "Quantity", "Cart value", "Status", "Detected at (UTC)"],
      rows: filtered(asQuery(req, query)).map((r) => [r.a.id, r.l.leadNumber, `${r.l.firstName} ${r.l.lastName}`, r.l.mobile, r.product.name, r.qty, money(r.value), r.status, iso(r.a.at)]),
    }),
    recordings: (req, query) => {
      const users = views.userMap(w(req));
      return {
        headers: ["id", "Call time (UTC)", "Customer", "Mobile", "Telecaller", "Lead status", "Duration (seconds)", "Recording"],
        rows: recs(asQuery(req, query)).map(({ x, l }) => [x.id, iso(x.at), `${l.firstName} ${l.lastName}`, l.mobile, users.get(x.agentId)?.name ?? "", l.workingStatus, x.durationSeconds, "Demo: no audio stored"]),
      };
    },
  });
  // dashboard cards (also read by the Manager / Admin / Telecaller dashboards)
  router.get("/abandonments/my-summary", view3, (req, res) => ok(res, views.abandonmentSummaries(w(req), v(req)).mySummary));
  router.get("/abandonments/distribution", assigners, (req, res) => ok(res, views.abandonmentSummaries(w(req), v(req)).distribution(String(req.query.range ?? "today"))));
  // the generic one-segment route goes LAST, so it never swallows the literal paths above
  router.get("/abandonments/:id", view3, (req, res) => { const r = one(req); return r ? ok(res, detail(w(req), r)) : fail(res, 404, "Abandoned lead not found"); });
}
