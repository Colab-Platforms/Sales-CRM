// Demo lead workflows: create, edit, status and follow-up reminders, assign, delete, and SIMULATED calls. Role gates mirror lead.routes.ts and calling.routes.ts. Everything
// changes only the session's own in-memory world; a "call" is a made-up record - no telephony provider is involved (demo.isolation.test.ts enforces that).
import type { Request, Response, Router } from "express";
import { DAY, HOUR, WORKING_STATUSES, demoId, type DemoCall, type DemoLead, type DemoWorld, type WorkingStatus } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import { sendCsv, sendXlsx, xlsxBuffer } from "./demo.export.js";
import { logAudit } from "./demo.money.js";
import * as views from "./demo.views.js";

const text = (v: unknown, max = 300): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const isStatus = (v: unknown): v is WorkingStatus => typeof v === "string" && (WORKING_STATUSES as string[]).includes(v);
const needsFollowUp = (s: WorkingStatus) => s === "CALL_BACK" || s === "FOLLOW_UP";

export function registerLeads(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
  const any3 = roles("ADMIN", "MANAGER", "SALESPERSON");
  const adminOnly = roles("ADMIN");
  const adminOrManager = roles("ADMIN", "MANAGER");

  // HR has no leads in the real CRM: every lead and call route refuses it
  router.use(["/lead", "/calling/leads", "/calling/calls", "/tasks"], (req, res, next) => (v(req).role === "HR" ? fail(res, 403, "Forbidden") : next()));
  const sendLeads = async (res: Response, format: unknown, { headers, rows }: ReturnType<typeof views.leadExport>) => {
    if (format !== "csv" && format !== "xlsx") return void fail(res, 400, "Choose Excel or CSV");
    if (format === "csv") return void sendCsv(res, "demo-leads.csv", headers, rows);
    sendXlsx(res, await xlsxBuffer("Leads", headers, rows), "demo-leads.xlsx", rows.length);
  };
  router.get("/lead/leads/export", any3, (req, res) => sendLeads(res, req.query.format, views.leadExport(w(req), v(req), req.query)));
  // only the ticked leads
  router.post("/lead/leads/export", any3, (req, res) => {
    const { format, leadIds } = body(req);
    if (!Array.isArray(leadIds) || leadIds.length === 0) return void fail(res, 400, "No leads selected");
    return sendLeads(res, format, views.leadExport(w(req), v(req), {}, leadIds.map(String)));
  });
  router.get("/lead/leads/bucket/summary", roles("MANAGER"), (req, res) => ok(res, views.bucketSummary(w(req), v(req))));

  const reminder = (world: DemoWorld, lead: DemoLead, userId: string, status: WorkingStatus, whenIso: unknown, note: unknown): string | null => {
    if (!needsFollowUp(status)) return null;
    const at = Date.parse(String(whenIso));
    if (!Number.isFinite(at)) return "Choose when to follow up.";
    for (const t of world.tasks) if (t.leadId === lead.id && !t.done) t.done = true; // one open reminder per lead
    world.tasks.push({ id: demoId(7, ++world.extra.counter), leadId: lead.id, userId, type: status === "CALL_BACK" ? "CALLBACK" : "FOLLOW_UP", description: text(note, 500) || null, scheduledAt: at, done: false });
    return null;
  };
  const note = (world: DemoWorld, lead: DemoLead, actorId: string, title: string, description: string | null, type: "NOTE" | "STATUS_CHANGE" | "LEAD_ASSIGNED" | "LEAD_CREATED") =>
    world.notes.push({ id: demoId(6, ++world.extra.counter), leadId: lead.id, actorId, at: Date.now(), title, description, type });

  router.post("/lead/leads", any3, (req, res) => {
    const world = w(req);
    const me = v(req);
    const b = body(req);
    const firstName = text(b.firstName, 80);
    if (!firstName) return void fail(res, 400, "A first name is required.");
    const mobile = text(b.mobile, 20);
    if (mobile && !/^\+?\d{8,15}$/.test(mobile)) return void fail(res, 400, "Enter a valid mobile number.");
    if (mobile && world.leads.some((l) => l.mobile === mobile)) return void fail(res, 409, "A lead with this mobile number already exists.");
    const source = world.sources.find((s) => s.id === b.sourceId) ?? world.sources[0]!;
    const n = world.leads.length + 1;
    const now = Date.now();
    const lead: DemoLead = {
      id: demoId(4, 1000 + ++world.extra.counter), leadNumber: `DEMO-L-${String(n).padStart(4, "0")}`, firstName, lastName: text(b.lastName, 80), mobile: mobile || `+9100000${String(70000 + n)}`, email: text(b.email, 120) || `demo.customer${n}@example.com`,
      location: text(b.location, 100), requirement: text(b.requirement, 300), sourceId: source.id, workingStatus: me.role === "SALESPERSON" ? "ASSIGNED" : "NEW", priority: b.priority === "LOW" || b.priority === "HIGH" ? b.priority : "MEDIUM",
      ownerId: me.role === "SALESPERSON" ? me.user.id : null, managerId: me.role === "SALESPERSON" ? me.user.managerId : me.role === "MANAGER" ? me.user.id : null, createdAt: now, updatedAt: now,
    };
    world.leads.unshift(lead);
    note(world, lead, me.user.id, "Lead created", null, "LEAD_CREATED");
    logAudit(world, "LEAD_CREATED", `Lead ${lead.leadNumber} created`, me.user.id, undefined, null);
    world.extra.audit[0]!.leadId = lead.id;
    ok(res, views.mapLead(world, lead), "Lead created (demo)", 201);
  });

  router.patch("/lead/leads/:id", any3, (req, res) => {
    const world = w(req);
    const me = v(req);
    const lead = views.findLead(world, me, String(req.params.id));
    if (!lead) return void fail(res, 404, "Lead not found");
    const b = body(req);
    if (typeof b.mobile === "string" && text(b.mobile) !== lead.mobile) {
      if (!/^\+?\d{8,15}$/.test(text(b.mobile))) return void fail(res, 400, "Enter a valid mobile number.");
      if (world.leads.some((l) => l.id !== lead.id && l.mobile === text(b.mobile))) return void fail(res, 409, "A lead with this mobile number already exists.");
      lead.mobile = text(b.mobile);
    }
    if (text(b.firstName)) lead.firstName = text(b.firstName, 80);
    if (typeof b.lastName === "string") lead.lastName = text(b.lastName, 80);
    if (typeof b.email === "string") lead.email = text(b.email, 120);
    if (typeof b.requirement === "string") lead.requirement = text(b.requirement, 300);
    if (typeof b.location === "string") lead.location = text(b.location, 100);
    if (b.priority === "LOW" || b.priority === "MEDIUM" || b.priority === "HIGH") lead.priority = b.priority;
    if (isStatus(b.workingStatus) && b.workingStatus !== lead.workingStatus) {
      const err = reminder(world, lead, me.user.id, b.workingStatus, b.followUpAt, b.note);
      if (err) return void fail(res, 400, err);
      lead.workingStatus = b.workingStatus;
      note(world, lead, me.user.id, `Status changed to ${b.workingStatus.replace(/_/g, " ").toLowerCase()}`, null, "STATUS_CHANGE");
    }
    if (text(b.note)) note(world, lead, me.user.id, "Note", text(b.note, 1000), "NOTE");
    lead.updatedAt = Date.now();
    ok(res, views.mapLead(world, lead));
  });

  router.delete("/lead/leads/:id", adminOnly, (req, res) => {
    const world = w(req);
    const i = world.leads.findIndex((l) => l.id === req.params.id);
    if (i < 0) return void fail(res, 404, "Lead not found");
    if (world.orders.some((o) => o.leadId === req.params.id)) return void fail(res, 409, "This lead has orders and cannot be deleted.");
    const id = world.leads[i]!.id;
    world.leads.splice(i, 1);
    world.calls = world.calls.filter((x) => x.leadId !== id);
    world.tasks = world.tasks.filter((x) => x.leadId !== id);
    world.notes = world.notes.filter((x) => x.leadId !== id);
    ok(res, { id }, "Lead deleted (demo)");
  });

  // ---- bulk actions ------------------------------------------------------------------------------------------------------------------------------------
  const pickLeads = (req: Request): DemoLead[] => {
    const ids = Array.isArray(body(req).leadIds) ? (body(req).leadIds as unknown[]).map(String) : [];
    const mine = new Map(views.leadsFor(w(req), v(req)).map((l) => [l.id, l]));
    return body(req).all === true ? [...mine.values()] : ids.flatMap((id) => (mine.has(id) ? [mine.get(id)!] : []));
  };
  router.post("/lead/leads/bulk/assign-manager", adminOnly, (req, res) => {
    const world = w(req);
    const targets = (body(req).method === "ROUND_ROBIN" ? (Array.isArray(body(req).managerIds) ? (body(req).managerIds as string[]) : []) : [text(body(req).managerId)]).filter((id) => world.users.some((u) => u.id === id && u.role === "MANAGER"));
    const leads = pickLeads(req);
    if (!targets.length || !leads.length) return void fail(res, 400, "Choose leads and a manager.");
    leads.forEach((l, i) => { l.managerId = targets[i % targets.length]!; l.ownerId = null; l.updatedAt = Date.now(); note(world, l, v(req).user.id, "Assigned to a manager", null, "LEAD_ASSIGNED"); });
    ok(res, { assignedCount: leads.length }, `${leads.length} assigned (demo)`);
  });
  router.post("/lead/leads/bulk/assign-salesperson", adminOrManager, (req, res) => {
    const world = w(req);
    const team = new Set(views.teamFor(world, v(req)).map((u) => u.id));
    const targets = (body(req).method === "ROUND_ROBIN" ? (Array.isArray(body(req).salespersonIds) ? (body(req).salespersonIds as string[]) : []) : [text(body(req).salespersonId)]).filter((id) => team.has(id));
    const leads = pickLeads(req);
    if (!targets.length || !leads.length) return void fail(res, 400, "Choose leads and a telecaller from your team.");
    let changed = 0;
    leads.forEach((l, i) => {
      const owner = world.users.find((u) => u.id === targets[i % targets.length])!;
      if (l.ownerId === owner.id) return;
      l.ownerId = owner.id; l.managerId = owner.managerId; if (l.workingStatus === "NEW") l.workingStatus = "ASSIGNED"; l.updatedAt = Date.now(); changed++;
      note(world, l, v(req).user.id, `Assigned to ${owner.name}`, null, "LEAD_ASSIGNED");
    });
    ok(res, { assignedCount: changed, unchangedCount: leads.length - changed }, `${changed} assigned (demo)`);
  });
  router.post("/lead/leads/bulk/update-status", adminOnly, (req, res) => {
    const world = w(req);
    const status = body(req).workingStatus;
    if (!isStatus(status)) return void fail(res, 400, "Choose a status.");
    const leads = pickLeads(req);
    if (!leads.length) return void fail(res, 400, "Select at least one lead.");
    for (const l of leads) {
      const err = reminder(world, l, l.ownerId ?? v(req).user.id, status, body(req).followUpAt, null);
      if (err) return void fail(res, 400, err);
    }
    for (const l of leads) { l.workingStatus = status; l.updatedAt = Date.now(); note(world, l, v(req).user.id, `Status changed to ${status.replace(/_/g, " ").toLowerCase()}`, null, "STATUS_CHANGE"); }
    ok(res, { updatedCount: leads.length }, `${leads.length} updated (demo)`);
  });
  router.post("/lead/leads/bulk/delete/preview", adminOnly, (req, res) => {
    const leads = pickLeads(req);
    const withOrders = leads.filter((l) => w(req).orders.some((o) => o.leadId === l.id)).length;
    ok(res, { matched: leads.length, deletable: leads.length - withOrders, skippedWithOrders: withOrders });
  });
  router.post("/lead/leads/bulk/delete", adminOnly, (req, res) => {
    const world = w(req);
    if (body(req).confirm !== true) return void fail(res, 400, "Confirm the deletion first.");
    const leads = pickLeads(req).filter((l) => !world.orders.some((o) => o.leadId === l.id));
    const skipped = pickLeads(req).length - leads.length;
    const gone = new Set(leads.map((l) => l.id));
    world.leads = world.leads.filter((l) => !gone.has(l.id));
    world.calls = world.calls.filter((x) => !gone.has(x.leadId));
    world.tasks = world.tasks.filter((x) => !gone.has(x.leadId));
    world.notes = world.notes.filter((x) => !gone.has(x.leadId));
    ok(res, { deleted: leads.length, remaining: 0, skippedWithOrders: skipped, done: true }, `${leads.length} deleted (demo)`);
  });

  // ---- follow-ups --------------------------------------------------------------------------------------------------------------------------------------
  router.patch("/tasks/:id/snooze", any3, (req, res) => {
    const visible = new Set(views.leadsFor(w(req), v(req)).map((l) => l.id));
    const t = w(req).tasks.find((x) => x.id === req.params.id && visible.has(x.leadId));
    if (!t) return void fail(res, 404, "Task not found");
    t.scheduledAt = Date.now() + Math.min(Math.max(Number(body(req).minutes) || 15, 1), 1440) * 60_000;
    ok(res, { id: t.id, scheduledAt: new Date(t.scheduledAt).toISOString() });
  });

  // ---- simulated calling (no telephony provider exists in the demo) ----------------------------------------------------------------------------------------
  router.post("/calling/leads/:leadId/click-to-call", any3, (req, res) => {
    const world = w(req);
    const lead = views.findLead(world, v(req), String(req.params.leadId));
    if (!lead) return void fail(res, 404, "Lead not found");
    if (!world.extra.virtualNumbers.some((n) => n.id === body(req).virtualNumberId && n.status === "ACTIVE")) return void fail(res, 400, "Choose one of the demo numbers to call from.");
    // The outcome is decided by the last digit of the (fictional) number, so the failure states can be demonstrated: 7 = no answer, 8 = busy, 9 = failed
    const digit = Number(lead.mobile.slice(-1));
    const status: DemoCall["status"] = digit === 7 ? "NO_ANSWER" : digit === 8 ? "BUSY" : digit === 9 ? "FAILED" : "COMPLETED";
    const call: DemoCall = { id: demoId(5, 2000 + ++world.extra.counter), leadId: lead.id, agentId: v(req).user.id, status, at: Date.now(), durationSeconds: status === "COMPLETED" ? 45 + digit * 17 : 0, notes: null };
    world.calls.push(call);
    lead.updatedAt = Date.now();
    logAudit(world, "CALL", status === "COMPLETED" ? "Call connected (simulated)" : `Call not connected: ${status.replace(/_/g, " ").toLowerCase()} (simulated)`, v(req).user.id);
    world.extra.audit[0]!.leadId = lead.id;
    ok(res, { callId: call.id, status }, "Call simulated - no real call was placed", 201);
  });
  router.patch("/calling/calls/:id/outcome", any3, (req, res) => {
    const world = w(req);
    const visible = new Set(views.leadsFor(world, v(req)).map((l) => l.id));
    const call = world.calls.find((x) => x.id === req.params.id && visible.has(x.leadId));
    if (!call) return void fail(res, 404, "Call not found");
    const outcome = views.callOutcomes().find((o) => o.id === body(req).outcomeId);
    if (!outcome) return void fail(res, 400, "Choose an outcome.");
    const lead = world.leads.find((l) => l.id === call.leadId)!;
    const map: Record<string, WorkingStatus> = { INTERESTED: "INTERESTED", NOT_INTERESTED: "NOT_INTERESTED", CALL_BACK: "CALL_BACK", NO_ANSWER: "RINGING" };
    const status = map[outcome.code] ?? lead.workingStatus;
    if (outcome.requiresFollowup) {
      const err = reminder(world, lead, v(req).user.id, status, body(req).followUpAt, body(req).notes);
      if (err) return void fail(res, 400, err);
    }
    call.notes = text(body(req).notes, 1000) || call.notes;
    (call as DemoCall & { outcome?: unknown }).outcome = { id: outcome.id, name: outcome.name, code: outcome.code };
    lead.workingStatus = status;
    lead.updatedAt = Date.now();
    note(world, lead, v(req).user.id, `Call outcome: ${outcome.name}`, call.notes, "NOTE");
    ok(res, { id: call.id, outcome: { id: outcome.id, name: outcome.name, code: outcome.code } }, "Outcome saved (demo)");
  });
  void DAY; void HOUR;
}
