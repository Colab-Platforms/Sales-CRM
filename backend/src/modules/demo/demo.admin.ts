// Demo workflows for staff, teams, recruitment, tickets, coupons, segments, sources and virtual numbers. Every handler reads and writes ONLY the session's own in-memory
// world; role gates mirror the real routes (admin.routes.ts, recruitment.routes.ts, tickets.routes.ts ...). No database, no integration, no network.
import type { NextFunction, Request, Response, Router } from "express";
import { DAY, HOUR, demoId, demoPhone, type DemoRole, type DemoUser, type DemoWorld } from "./demo.data.js";
import type { DemoApplication, DemoTicket } from "./demo.extra.js";
import type { Viewer } from "./demo.views.js";

export interface Ctx {
  w: (req: Request) => DemoWorld;
  v: (req: Request) => Viewer;
  ok: (res: Response, data: unknown, message?: string, status?: number) => void;
  fail: (res: Response, status: number, message: string) => void;
  roles: (...r: DemoRole[]) => (req: Request, res: Response, next: NextFunction) => void;
}

const iso = (ms: number) => new Date(ms).toISOString();
const text = (v: unknown, max = 200): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const page = (q: Record<string, unknown>, size = 20) => ({ page: Math.max(Number(q.page) || 1, 1), pageSize: Math.min(Math.max(Number(q.pageSize) || size, 1), 200) });
const nextId = (w: DemoWorld, kind: number) => demoId(kind, ++w.extra.counter);

const staffView = (w: DemoWorld, u: DemoUser) => {
  const manager = u.managerId ? w.users.find((m) => m.id === u.managerId) : undefined;
  return { id: u.id, name: u.name, username: u.username, email: u.email, phone: u.phone, role: u.role, status: u.status, ...(u.role === "SALESPERSON" ? { reportingManager: manager ? { id: manager.id, name: manager.name, username: manager.username } : null } : {}) };
};

export function groupView(w: DemoWorld, id: string) {
  const g = w.extra.groups.find((x) => x.id === id);
  if (!g) return null;
  const manager = w.users.find((u) => u.id === g.managerId);
  return {
    id: g.id, name: g.name, description: g.description, managerId: g.managerId, manager: manager ? { id: manager.id, name: manager.name, username: manager.username } : { id: g.managerId, name: "Unknown", username: "" }, status: g.status, createdAt: iso(g.createdAt), updatedAt: iso(g.updatedAt),
    members: g.memberIds.map((uid) => w.users.find((u) => u.id === uid)).filter((u): u is DemoUser => Boolean(u)).map((u, i) => ({ id: demoId(12, Number(u.id.slice(-2)) * 100 + i), userId: u.id, isActive: u.status === "ACTIVE", joinedAt: iso(g.createdAt + DAY), user: { id: u.id, name: u.name, username: u.username, phone: u.phone, status: u.status } })),
  };
}

export function registerAdmin(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const adminOrHr = roles("ADMIN", "HR");
  const adminOnly = roles("ADMIN");
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;

  // ---- staff directory (admin.routes.ts) ---------------------------------------------------------------------------------------------------------------
  const listBy = (role: DemoUser["role"]) => (req: Request, res: Response) => ok(res, w(req).users.filter((u) => u.role === role).map((u) => staffView(w(req), u)));
  router.get("/admin/managers", adminOrHr, listBy("MANAGER"));
  router.get("/admin/salespersons", adminOrHr, listBy("SALESPERSON"));
  router.get("/admin/recruiters", adminOrHr, listBy("RECRUITER"));
  router.get("/admin/hr", adminOnly, listBy("HR"));
  router.get("/admin/admins", adminOnly, listBy("ADMIN"));

  const create = (role: DemoUser["role"]) => (req: Request, res: Response) => {
    const world = w(req);
    const b = body(req);
    const name = text(b.name, 100);
    const username = text(b.username, 60).toLowerCase();
    if (!name || !username || text(b.password, 200).length < 6) return void fail(res, 400, "Name, username and a password of at least 6 characters are required.");
    if (world.users.some((u) => u.username.toLowerCase() === username)) return void fail(res, 409, "That username is already taken.");
    const seq = ++world.extra.counter;
    // The password is validated and DROPPED: the demo never stores one.
    const user: DemoUser = { id: demoId(1, seq), name, username, email: text(b.email, 120) || `${username.replace(/[^a-z0-9]/g, "")}@example.com`, phone: text(b.phone, 20) || demoPhone(seq), role, status: "ACTIVE", managerId: role === "SALESPERSON" ? text(b.reportingManagerId) || null : null };
    world.users.push(user);
    ok(res, staffView(world, user), "Created (demo)", 201);
  };
  router.post("/admin/managers", adminOrHr, create("MANAGER"));
  router.post("/admin/salespersons", adminOrHr, create("SALESPERSON"));
  router.post("/admin/recruiters", adminOrHr, create("RECRUITER"));
  router.post("/admin/hr", adminOnly, create("HR"));
  router.post("/admin/admins", adminOnly, create("ADMIN"));

  const update = (role: DemoUser["role"]) => (req: Request, res: Response) => {
    const world = w(req);
    const u = world.users.find((x) => x.id === req.params.id && x.role === role);
    if (!u) return void fail(res, 404, "User not found");
    const b = body(req);
    if (text(b.name)) u.name = text(b.name, 100);
    if (text(b.phone)) u.phone = text(b.phone, 20);
    if (text(b.username)) {
      const username = text(b.username, 60).toLowerCase();
      if (world.users.some((x) => x.id !== u.id && x.username.toLowerCase() === username)) return void fail(res, 409, "That username is already taken.");
      u.username = username;
    }
    if (b.status === "ACTIVE" || b.status === "INACTIVE") u.status = b.status;
    if (role === "SALESPERSON" && text(b.reportingManagerId)) u.managerId = text(b.reportingManagerId);
    ok(res, staffView(world, u));
  };
  router.patch("/admin/managers/:id", adminOnly, update("MANAGER"));
  router.patch("/admin/salespersons/:id", adminOrHr, update("SALESPERSON"));
  router.patch("/admin/recruiters/:id", adminOrHr, update("RECRUITER"));
  router.delete("/admin/managers/:id", adminOnly, (req, res) => {
    const u = w(req).users.find((x) => x.id === req.params.id && x.role === "MANAGER");
    if (!u) return void fail(res, 404, "Manager not found");
    u.status = "INACTIVE";
    ok(res, staffView(w(req), u), "Deactivated (demo)");
  });
  const password = (role: DemoUser["role"], gate: ReturnType<Ctx["roles"]>, path: string) =>
    router.patch(path, gate, (req, res) => {
      const u = w(req).users.find((x) => x.id === req.params.id && x.role === role);
      if (!u) return void fail(res, 404, "User not found");
      if (text(body(req).password, 200).length < 6) return void fail(res, 400, "The new password must be at least 6 characters.");
      ok(res, { id: u.id }, "Password updated (demo - nothing was stored)");
    });
  password("MANAGER", adminOnly, "/admin/managers/:id/password");
  password("HR", adminOnly, "/admin/hr/:id/password");
  password("ADMIN", adminOnly, "/admin/admins/:id/password");
  password("RECRUITER", adminOrHr, "/admin/recruiters/:id/password");
  password("SALESPERSON", adminOrHr, "/admin/salespersons/:id/password");

  // ---- teams / groups ----------------------------------------------------------------------------------------------------------------------------------
  const syncOwners = (world: DemoWorld) => {
    // membership decides the reporting manager, as in the real CRM
    for (const g of world.extra.groups) for (const uid of g.memberIds) { const u = world.users.find((x) => x.id === uid); if (u) u.managerId = g.managerId; }
  };
  router.get("/admin/groups", adminOrHr, (req, res) => ok(res, w(req).extra.groups.map((g) => groupView(w(req), g.id))));
  router.get("/manager/groups", roles("ADMIN", "MANAGER"), (req, res) => ok(res, w(req).extra.groups.filter((g) => v(req).role === "ADMIN" || g.managerId === v(req).user.id).map((g) => groupView(w(req), g.id))));
  router.get("/manager/salespersons/mine", roles("ADMIN", "MANAGER"), (req, res) => {
    const world = w(req);
    const me = v(req);
    const rows = world.users.filter((u) => u.role === "SALESPERSON" && (me.role === "ADMIN" || u.managerId === me.user.id));
    ok(res, rows.map((u) => { const g = world.extra.groups.find((x) => x.memberIds.includes(u.id)); return { id: u.id, name: u.name, username: u.username, phone: u.phone, status: u.status, groupId: g?.id ?? null, groupName: g?.name ?? null }; }));
  });
  router.get("/admin/groups/:id", adminOrHr, (req, res) => {
    const g = groupView(w(req), String(req.params.id));
    return g ? ok(res, g) : fail(res, 404, "Group not found");
  });
  router.post("/admin/groups", adminOrHr, (req, res) => {
    const world = w(req);
    const b = body(req);
    const name = text(b.name, 100);
    const manager = world.users.find((u) => u.id === b.managerId && u.role === "MANAGER");
    if (!name || !manager) return void fail(res, 400, "A name and a manager are required.");
    if (world.extra.groups.some((g) => g.name.toLowerCase() === name.toLowerCase())) return void fail(res, 409, "A group with that name already exists.");
    const g = { id: nextId(world, 10), name, description: text(b.description, 300) || null, managerId: manager.id, status: "ACTIVE" as const, createdAt: Date.now(), updatedAt: Date.now(), memberIds: [] };
    world.extra.groups.push(g);
    ok(res, groupView(world, g.id), "Group created (demo)", 201);
  });
  router.patch("/admin/groups/:id", adminOrHr, (req, res) => {
    const world = w(req);
    const g = world.extra.groups.find((x) => x.id === req.params.id);
    if (!g) return void fail(res, 404, "Group not found");
    const b = body(req);
    if (text(b.name)) g.name = text(b.name, 100);
    if (typeof b.description === "string") g.description = text(b.description, 300) || null;
    if (b.status === "ACTIVE" || b.status === "INACTIVE") g.status = b.status;
    if (text(b.managerId) && world.users.some((u) => u.id === b.managerId && u.role === "MANAGER")) g.managerId = text(b.managerId);
    g.updatedAt = Date.now();
    syncOwners(world);
    ok(res, groupView(world, g.id));
  });
  router.delete("/admin/groups/:id", adminOrHr, (req, res) => {
    const world = w(req);
    const i = world.extra.groups.findIndex((x) => x.id === req.params.id);
    if (i < 0) return void fail(res, 404, "Group not found");
    world.extra.groups.splice(i, 1);
    ok(res, { id: String(req.params.id) }, "Group deleted (demo)");
  });
  router.post("/admin/groups/:id/members/existing", adminOrHr, (req, res) => {
    const world = w(req);
    const g = world.extra.groups.find((x) => x.id === req.params.id);
    const u = world.users.find((x) => x.id === body(req).userId && x.role === "SALESPERSON");
    if (!g || !u) return void fail(res, 404, "Group or telecaller not found");
    for (const other of world.extra.groups) other.memberIds = other.memberIds.filter((m) => m !== u.id);
    g.memberIds.push(u.id);
    syncOwners(world);
    ok(res, groupView(world, g.id), "Added (demo)");
  });
  router.post("/admin/groups/:id/members", adminOrHr, (req, res) => {
    const world = w(req);
    const g = world.extra.groups.find((x) => x.id === req.params.id);
    if (!g) return void fail(res, 404, "Group not found");
    const b = body(req);
    const username = text(b.username, 60).toLowerCase();
    if (!text(b.name) || !username || text(b.password, 200).length < 6) return void fail(res, 400, "Name, username and a password of at least 6 characters are required.");
    if (world.users.some((u) => u.username.toLowerCase() === username)) return void fail(res, 409, "That username is already taken.");
    const seq = ++world.extra.counter;
    const user: DemoUser = { id: demoId(1, seq), name: text(b.name, 100), username, email: `${username.replace(/[^a-z0-9]/g, "")}@example.com`, phone: text(b.phone, 20) || demoPhone(seq), role: "SALESPERSON", status: "ACTIVE", managerId: g.managerId };
    world.users.push(user);
    g.memberIds.push(user.id);
    ok(res, groupView(world, g.id), "Telecaller added (demo)", 201);
  });
  router.delete("/admin/groups/:id/members/:userId", adminOrHr, (req, res) => {
    const g = w(req).extra.groups.find((x) => x.id === req.params.id);
    if (!g) return void fail(res, 404, "Group not found");
    g.memberIds = g.memberIds.filter((m) => m !== req.params.userId);
    ok(res, groupView(w(req), g.id), "Removed (demo)");
  });

  // ---- recruitment (recruitment.routes.ts: Admin and HR) -----------------------------------------------------------------------------------------------
  const jobSummary = (world: DemoWorld, j: DemoWorld["extra"]["jobs"][number]) => {
    const apps = world.extra.applications.filter((a) => a.jobId === j.id);
    return { id: j.id, title: j.title, department: j.department, location: j.location, status: j.status, createdAt: iso(j.createdAt), totalApplications: apps.length, unassignedApplications: apps.filter((a) => !a.recruiterId).length };
  };
  const appView = (world: DemoWorld, a: DemoApplication) => {
    const r = a.recruiterId ? world.users.find((u) => u.id === a.recruiterId) : undefined;
    const j = world.extra.jobs.find((x) => x.id === a.jobId)!;
    return { id: a.id, jobId: a.jobId, name: a.name, mobile: a.mobile, email: a.email, resumeUrl: a.resumeUrl, extra: null, status: a.status, notes: a.notes, recruiterId: a.recruiterId, recruiter: r ? { id: r.id, name: r.name } : null, job: { id: j.id, title: j.title }, createdAt: iso(a.createdAt) };
  };
  const listApps = (world: DemoWorld, q: Record<string, unknown>, jobId?: string) => {
    let rows = world.extra.applications.filter((a) => !jobId || a.jobId === jobId);
    if (text(q.jobId)) rows = rows.filter((a) => a.jobId === q.jobId);
    if (text(q.status)) rows = rows.filter((a) => a.status === q.status);
    if (text(q.recruiterId)) rows = rows.filter((a) => (q.recruiterId === "unassigned" ? !a.recruiterId : a.recruiterId === q.recruiterId));
    const s = text(q.q).toLowerCase();
    if (s) rows = rows.filter((a) => `${a.name} ${a.mobile} ${a.email}`.toLowerCase().includes(s));
    rows = [...rows].sort((a, b) => b.createdAt - a.createdAt);
    const p = page(q);
    return { items: rows.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((a) => appView(world, a)), total: rows.length, page: p.page, pageSize: p.pageSize };
  };
  router.get("/recruitment/jobs", adminOrHr, (req, res) => ok(res, w(req).extra.jobs.map((j) => jobSummary(w(req), j))));
  router.post("/recruitment/jobs", adminOrHr, (req, res) => {
    const world = w(req);
    const title = text(body(req).title, 120);
    if (!title) return void fail(res, 400, "A job title is required.");
    const j = { id: nextId(world, 20), title, department: text(body(req).department) || null, location: text(body(req).location) || null, status: "OPEN" as const, createdAt: Date.now() };
    world.extra.jobs.unshift(j);
    ok(res, jobSummary(world, j), "Job created (demo)", 201);
  });
  router.get("/recruitment/jobs/:id", adminOrHr, (req, res) => {
    const j = w(req).extra.jobs.find((x) => x.id === req.params.id);
    return j ? ok(res, jobSummary(w(req), j)) : fail(res, 404, "Job not found");
  });
  router.patch("/recruitment/jobs/:id", adminOrHr, (req, res) => {
    const j = w(req).extra.jobs.find((x) => x.id === req.params.id);
    if (!j) return void fail(res, 404, "Job not found");
    const b = body(req);
    if (text(b.title)) j.title = text(b.title, 120);
    if (typeof b.department === "string") j.department = text(b.department) || null;
    if (typeof b.location === "string") j.location = text(b.location) || null;
    if (b.status === "OPEN" || b.status === "CLOSED") j.status = b.status;
    ok(res, jobSummary(w(req), j));
  });
  router.get("/recruitment/jobs/:id/applications", adminOrHr, (req, res) => ok(res, listApps(w(req), req.query, String(req.params.id))));
  router.get("/recruitment/applications", adminOrHr, (req, res) => ok(res, listApps(w(req), req.query)));
  router.get("/recruitment/applications/:id", adminOrHr, (req, res) => {
    const a = w(req).extra.applications.find((x) => x.id === req.params.id);
    return a ? ok(res, appView(w(req), a)) : fail(res, 404, "Application not found");
  });
  router.patch("/recruitment/applications/:id", adminOrHr, (req, res) => {
    const a = w(req).extra.applications.find((x) => x.id === req.params.id);
    if (!a) return void fail(res, 404, "Application not found");
    const b = body(req);
    if (typeof b.status === "string") a.status = b.status;
    if (typeof b.notes === "string") a.notes = text(b.notes, 1000) || null;
    ok(res, appView(w(req), a));
  });
  router.post("/recruitment/applications", adminOrHr, (req, res) => {
    const world = w(req);
    const b = body(req);
    if (!world.extra.jobs.some((j) => j.id === b.jobId) || !text(b.name) || !/^\+?\d{8,15}$/.test(text(b.mobile))) return void fail(res, 400, "A job, a name and a valid mobile number are required.");
    if (world.extra.applications.some((a) => a.jobId === b.jobId && a.mobile === text(b.mobile))) return void fail(res, 409, "This candidate has already applied for this job.");
    const a: DemoApplication = { id: nextId(world, 21), jobId: String(b.jobId), name: text(b.name, 100), mobile: text(b.mobile, 20), email: text(b.email) || null, resumeUrl: text(b.resumeUrl, 300) || null, status: "NEW", notes: text(b.notes, 1000) || null, recruiterId: null, createdAt: Date.now() };
    world.extra.applications.unshift(a);
    ok(res, appView(world, a), "Candidate added (demo)", 201);
  });
  router.post("/recruitment/applications/assign", adminOrHr, (req, res) => {
    const world = w(req);
    const b = body(req);
    const ids = Array.isArray(b.applicationIds) ? b.applicationIds.map(String) : [];
    const rec = (Array.isArray(b.recruiterIds) ? b.recruiterIds.map(String) : []).filter((id) => world.users.some((u) => u.id === id && u.role === "RECRUITER"));
    if (!ids.length || !rec.length) return void fail(res, 400, "Choose candidates and at least one recruiter.");
    let n = 0;
    for (const a of world.extra.applications) if (ids.includes(a.id)) { a.recruiterId = rec[n % rec.length]!; if (a.status === "NEW") a.status = "ASSIGNED"; n++; }
    ok(res, { assigned: n }, `${n} assigned (demo)`);
  });
  router.get("/recruitment/distribution", adminOrHr, (req, res) => {
    const world = w(req);
    ok(res, { unassigned: world.extra.applications.filter((a) => !a.recruiterId).length, recruiters: world.users.filter((u) => u.role === "RECRUITER").map((r) => { const mine = world.extra.applications.filter((a) => a.recruiterId === r.id); return { id: r.id, name: r.name, status: r.status, total: mine.length, pending: mine.filter((a) => a.status === "ASSIGNED" || a.status === "RINGING" || a.status === "CALL_BACK").length, shortlisted: mine.filter((a) => a.status === "SHORTLISTED").length }; }) });
  });

  // ---- support tickets (Telecaller raises; Manager and Admin follow) ------------------------------------------------------------------------------------
  const actor = (world: DemoWorld, id: string | null) => { const u = world.users.find((x) => x.id === id); return u ? { id: u.id, name: u.name, role: u.role } : null; };
  const ticketView = (world: DemoWorld, t: DemoTicket) => ({ id: t.id, ticketNumber: t.ticketNumber, category: t.category, priority: t.priority, status: t.status, subject: t.subject, description: t.description, raisedBy: actor(world, t.raisedById), resolvedBy: actor(world, t.resolvedById), resolvedAt: t.resolvedAt ? iso(t.resolvedAt) : null, commentCount: t.comments.length, createdAt: iso(t.createdAt), updatedAt: iso(t.updatedAt) });
  const visibleTickets = (req: Request) => {
    const world = w(req);
    const me = v(req);
    return world.extra.tickets.filter((t) => me.role === "ADMIN" || (me.role === "SALESPERSON" ? t.raisedById === me.user.id : world.users.find((u) => u.id === t.raisedById)?.managerId === me.user.id));
  };
  const ticketRoles = roles("ADMIN", "MANAGER", "SALESPERSON");
  router.get("/tickets/open-count", ticketRoles, (req, res) => ok(res, { count: visibleTickets(req).filter((t) => t.status === "OPEN" || t.status === "IN_PROGRESS").length }));
  router.get("/tickets", ticketRoles, (req, res) => {
    let rows = visibleTickets(req).sort((a, b) => b.createdAt - a.createdAt);
    if (text(req.query.status)) rows = rows.filter((t) => t.status === req.query.status);
    const p = page(req.query);
    ok(res, { items: rows.slice((p.page - 1) * p.pageSize, p.page * p.pageSize).map((t) => ticketView(w(req), t)), total: rows.length, page: p.page, pageSize: p.pageSize });
  });
  router.post("/tickets", roles("SALESPERSON"), (req, res) => {
    const world = w(req);
    const b = body(req);
    if (!text(b.subject) || !text(b.description)) return void fail(res, 400, "A subject and a description are required.");
    const now = Date.now();
    const t: DemoTicket = { id: nextId(world, 22), ticketNumber: 1000 + world.extra.tickets.length + 1, category: text(b.category) || "OTHER", priority: text(b.priority) || "MEDIUM", status: "OPEN", subject: text(b.subject, 150), description: text(b.description, 2000), raisedById: v(req).user.id, resolvedById: null, resolvedAt: null, createdAt: now, updatedAt: now, comments: [] };
    world.extra.tickets.unshift(t);
    ok(res, ticketView(world, t), "Ticket raised (demo - no one is notified)", 201);
  });
  const findTicket = (req: Request) => visibleTickets(req).find((t) => t.id === req.params.id);
  router.get("/tickets/:id", ticketRoles, (req, res) => {
    const t = findTicket(req);
    return t ? ok(res, { ...ticketView(w(req), t), comments: t.comments.map((m) => ({ id: m.id, body: m.body, author: actor(w(req), m.authorId), createdAt: iso(m.createdAt) })) }) : fail(res, 404, "Ticket not found");
  });
  router.post("/tickets/:id/comments", ticketRoles, (req, res) => {
    const t = findTicket(req);
    if (!t) return void fail(res, 404, "Ticket not found");
    if (!text(body(req).body)) return void fail(res, 400, "Write a comment first.");
    t.comments.push({ id: nextId(w(req), 23), body: text(body(req).body, 2000), authorId: v(req).user.id, createdAt: Date.now() });
    t.updatedAt = Date.now();
    ok(res, { ...ticketView(w(req), t), comments: t.comments.map((m) => ({ id: m.id, body: m.body, author: actor(w(req), m.authorId), createdAt: iso(m.createdAt) })) }, "Comment added (demo)", 201);
  });
  router.patch("/tickets/:id/status", ticketRoles, (req, res) => {
    const t = findTicket(req);
    const status = text(body(req).status);
    if (!t) return void fail(res, 404, "Ticket not found");
    if (!["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"].includes(status)) return void fail(res, 400, "Choose a valid status.");
    t.status = status;
    t.updatedAt = Date.now();
    if (status === "RESOLVED" || status === "CLOSED") { t.resolvedById = v(req).user.id; t.resolvedAt = Date.now(); }
    ok(res, ticketView(w(req), t));
  });

  // ---- coupons (Admin) ---------------------------------------------------------------------------------------------------------------------------------
  const couponBody = (b: Record<string, unknown>) => ({ code: text(b.code, 40).toUpperCase(), discountType: b.discountType === "FIXED" ? ("FIXED" as const) : ("PERCENT" as const), discountValue: text(b.discountValue, 12), eligibility: (["ALL", "REGULAR", "DISTRIBUTOR"].includes(text(b.eligibility)) ? text(b.eligibility) : "ALL") as "ALL" | "REGULAR" | "DISTRIBUTOR", minOrderValue: text(b.minOrderValue, 12) || null, maxDiscount: text(b.maxDiscount, 12) || null });
  const couponError = (x: ReturnType<typeof couponBody>) => (!/^[A-Z0-9_-]{3,40}$/.test(x.code) ? "Use 3-40 letters or numbers for the code." : !(Number(x.discountValue) > 0) ? "Enter a discount greater than zero." : x.discountType === "PERCENT" && Number(x.discountValue) > 100 ? "A percentage cannot exceed 100." : null);
  router.get("/coupons", adminOnly, (req, res) => ok(res, w(req).extra.coupons));
  router.post("/coupons", adminOnly, (req, res) => {
    const world = w(req);
    const x = couponBody(body(req));
    const err = couponError(x);
    if (err) return void fail(res, 400, err);
    if (world.extra.coupons.some((cp) => cp.code === x.code)) return void fail(res, 409, "A coupon with that code already exists.");
    const cp = { id: nextId(world, 24), ...x, isActive: body(req).isActive !== false, usedByOrders: 0 };
    world.extra.coupons.unshift(cp);
    ok(res, cp, "Coupon created (demo)", 201);
  });
  router.put("/coupons/:id", adminOnly, (req, res) => {
    const cp = w(req).extra.coupons.find((x) => x.id === req.params.id);
    if (!cp) return void fail(res, 404, "Coupon not found");
    const x = couponBody(body(req));
    const err = couponError(x);
    if (err) return void fail(res, 400, err);
    if (w(req).extra.coupons.some((o) => o.id !== cp.id && o.code === x.code)) return void fail(res, 409, "A coupon with that code already exists.");
    Object.assign(cp, x);
    ok(res, cp);
  });
  router.patch("/coupons/:id/active", adminOnly, (req, res) => {
    const cp = w(req).extra.coupons.find((x) => x.id === req.params.id);
    if (!cp) return void fail(res, 404, "Coupon not found");
    cp.isActive = body(req).isActive === true;
    ok(res, cp);
  });
  router.delete("/coupons/:id", adminOnly, (req, res) => {
    const world = w(req);
    const i = world.extra.coupons.findIndex((x) => x.id === req.params.id);
    if (i < 0) return void fail(res, 404, "Coupon not found");
    const used = world.extra.coupons[i]!.usedByOrders > 0;
    if (used) world.extra.coupons[i]!.isActive = false;
    else world.extra.coupons.splice(i, 1);
    ok(res, { deleted: used ? "soft" : "hard" });
  });
  router.patch("/coupons/customer-type/:leadId", roles("ADMIN", "MANAGER"), (req, res) => ok(res, { leadId: String(req.params.leadId), customerType: body(req).customerType === "DISTRIBUTOR" ? "DISTRIBUTOR" : "REGULAR" }));

  // ---- segments (list for Admin / Manager / Telecaller; manage: Admin) ------------------------------------------------------------------------------------
  const segView = (world: DemoWorld, s: DemoWorld["extra"]["segments"][number], counts: boolean) => {
    const owned = world.leads.filter((l) => s.leadIds.includes(l.id));
    return { id: s.id, name: s.name, color: s.color, isActive: s.isActive, isSystem: s.isSystem, createdAt: iso(s.createdAt), counts: counts ? { total: owned.length, assigned: owned.filter((l) => l.ownerId || l.managerId).length, unassigned: owned.filter((l) => !l.ownerId && !l.managerId).length, withManagerOnly: owned.filter((l) => l.managerId && !l.ownerId).length, withSalesperson: owned.filter((l) => l.ownerId).length } : null };
  };
  router.get("/segments", roles("ADMIN", "MANAGER", "SALESPERSON"), (req, res) => {
    const withCounts = req.query.counts === "true" && v(req).role !== "SALESPERSON";
    const inactive = req.query.includeInactive === "true";
    ok(res, w(req).extra.segments.filter((s) => inactive || s.isActive).map((s) => segView(w(req), s, withCounts)));
  });
  router.get("/segments/:id", roles("ADMIN", "MANAGER"), (req, res) => {
    const s = w(req).extra.segments.find((x) => x.id === req.params.id);
    return s ? ok(res, segView(w(req), s, true)) : fail(res, 404, "Segment not found");
  });
  router.post("/segments", adminOnly, (req, res) => {
    const world = w(req);
    const name = text(body(req).name, 80);
    if (!name) return void fail(res, 400, "A segment name is required.");
    if (world.extra.segments.some((s) => s.name.toLowerCase() === name.toLowerCase())) return void fail(res, 409, "A segment with that name already exists.");
    const s = { id: nextId(world, 25), name, color: text(body(req).color, 9) || "#0ea5e9", isActive: true, isSystem: false, createdAt: Date.now(), leadIds: [] as string[] };
    world.extra.segments.push(s);
    ok(res, segView(world, s, true), "Segment created (demo)", 201);
  });
  router.patch("/segments/:id", adminOnly, (req, res) => {
    const s = w(req).extra.segments.find((x) => x.id === req.params.id);
    if (!s) return void fail(res, 404, "Segment not found");
    const b = body(req);
    if (text(b.name)) s.name = text(b.name, 80);
    if (text(b.color)) s.color = text(b.color, 9);
    if (typeof b.isActive === "boolean") s.isActive = b.isActive;
    ok(res, segView(w(req), s, true));
  });
  router.delete("/segments/:id", adminOnly, (req, res) => {
    const world = w(req);
    const i = world.extra.segments.findIndex((x) => x.id === req.params.id);
    if (i < 0) return void fail(res, 404, "Segment not found");
    world.extra.segments.splice(i, 1);
    ok(res, { id: String(req.params.id) }, "Segment deleted (demo)");
  });

  // ---- lead sources (Admin) ----------------------------------------------------------------------------------------------------------------------------
  type Src = DemoWorld["sources"][number] & { code?: string; description?: string | null; type?: string; status?: string; createdAt?: number; externalAccountId?: string | null };
  const srcView = (world: DemoWorld, s: Src) => ({ id: s.id, name: s.name, code: s.code ?? s.name.toLowerCase().replace(/\W+/g, "_"), description: s.description ?? "Fictional demo source", type: s.type ?? "MANUAL", status: s.status ?? "ACTIVE", config: null, hasCredentials: false, externalAccountId: s.externalAccountId ?? null, lastSyncedAt: null, lastSyncStatus: null, lastSyncError: null, createdAt: iso(s.createdAt ?? world.builtAt - 150 * DAY), updatedAt: iso(world.builtAt - 5 * DAY) });
  router.get("/integrations/sources", adminOnly, (req, res) => ok(res, (w(req).sources as Src[]).map((s) => srcView(w(req), s))));
  router.post("/integrations/sources", adminOnly, (req, res) => {
    const world = w(req);
    const name = text(body(req).name, 80);
    if (!name || !["MANUAL", "CSV", "META", "SHOPIFY", "API"].includes(text(body(req).type))) return void fail(res, 400, "A name and a valid type are required.");
    if (world.sources.some((s) => s.name.toLowerCase() === name.toLowerCase())) return void fail(res, 409, "A source with that name already exists.");
    const s: Src = { id: nextId(world, 2), name, type: text(body(req).type), description: text(body(req).description) || null, status: "ACTIVE", createdAt: Date.now() };
    world.sources.push(s);
    // credentials are validated for presence and DROPPED: nothing is stored or used
    ok(res, srcView(world, s), "Source created (demo - no credentials stored)", 201);
  });
  router.patch("/integrations/sources/:id", adminOnly, (req, res) => {
    const s = (w(req).sources as Src[]).find((x) => x.id === req.params.id);
    if (!s) return void fail(res, 404, "Source not found");
    if (text(body(req).name)) s.name = text(body(req).name, 80);
    if (typeof body(req).description === "string") s.description = text(body(req).description, 300) || null;
    ok(res, srcView(w(req), s));
  });
  router.patch("/integrations/sources/:id/status", adminOnly, (req, res) => {
    const s = (w(req).sources as Src[]).find((x) => x.id === req.params.id);
    if (!s) return void fail(res, 404, "Source not found");
    s.status = s.status === "INACTIVE" ? "ACTIVE" : "INACTIVE";
    ok(res, srcView(w(req), s));
  });
  router.get("/integrations/sources/:id/events", adminOnly, (req, res) => ok(res, [0, 1, 2, 3].map((i) => ({ id: demoId(29, i + 1), provider: "demo", eventType: "lead.created", status: i === 3 ? "FAILED" : "PROCESSED", errorMessage: i === 3 ? "Simulated: missing phone number" : null, receivedAt: iso(w(req).builtAt - (i + 1) * 3 * HOUR), processedAt: iso(w(req).builtAt - (i + 1) * 3 * HOUR + 2000) }))));
  router.get("/integrations/shopify/crm-order-sync", adminOnly, (_req, res) => ok(res, { enabled: false, updatedAt: null, updatedBy: null }));
  router.put("/integrations/shopify/crm-order-sync", adminOnly, (req, res) => ok(res, { enabled: body(req).enabled === true, updatedAt: iso(Date.now()), updatedBy: v(req).user.name }, "Saved (demo - Shopify is never contacted)"));

  // ---- virtual numbers (list: everyone who calls; manage: Admin and Manager) ------------------------------------------------------------------------------------
  const vnView = (n: DemoWorld["extra"]["virtualNumbers"][number]) => ({ id: n.id, number: n.number, displayName: n.displayName, provider: n.provider, providerNumberId: n.providerNumberId, groupId: n.groupId, status: n.status, createdAt: iso(n.createdAt), updatedAt: iso(n.updatedAt) });
  router.get("/calling/virtual-numbers", (req, res) => ok(res, w(req).extra.virtualNumbers.filter((n) => n.status === "ACTIVE").map((n) => ({ id: n.id, number: n.number, displayName: n.displayName, provider: n.provider }))));
  router.get("/calling/virtual-numbers/all", roles("ADMIN", "MANAGER"), (req, res) => ok(res, w(req).extra.virtualNumbers.map(vnView)));
  router.post("/calling/virtual-numbers", roles("ADMIN", "MANAGER"), (req, res) => {
    const world = w(req);
    const number = text(body(req).number, 20);
    if (!/^\+?\d{8,15}$/.test(number)) return void fail(res, 400, "Enter a valid number.");
    if (world.extra.virtualNumbers.some((n) => n.number === number)) return void fail(res, 409, "That number is already added.");
    const n = { id: nextId(world, 26), number, displayName: text(body(req).displayName) || null, provider: text(body(req).provider) || "demo-telephony", providerNumberId: text(body(req).providerNumberId) || null, groupId: text(body(req).groupId) || null, status: "ACTIVE" as const, createdAt: Date.now(), updatedAt: Date.now() };
    world.extra.virtualNumbers.push(n);
    ok(res, vnView(n), "Number added (demo)", 201);
  });
  router.patch("/calling/virtual-numbers/:id", roles("ADMIN", "MANAGER"), (req, res) => {
    const n = w(req).extra.virtualNumbers.find((x) => x.id === req.params.id);
    if (!n) return void fail(res, 404, "Number not found");
    const b = body(req);
    if (typeof b.displayName === "string") n.displayName = text(b.displayName) || null;
    if (text(b.provider)) n.provider = text(b.provider);
    if (b.status === "ACTIVE" || b.status === "INACTIVE") n.status = b.status;
    n.updatedAt = Date.now();
    ok(res, vnView(n));
  });
  router.delete("/calling/virtual-numbers/:id", roles("ADMIN", "MANAGER"), (req, res) => {
    const world = w(req);
    const i = world.extra.virtualNumbers.findIndex((x) => x.id === req.params.id);
    if (i < 0) return void fail(res, 404, "Number not found");
    world.extra.virtualNumbers.splice(i, 1);
    ok(res, { id: String(req.params.id) }, "Number removed (demo)");
  });
}
