// TEAM LEAD ACCESS end to end: the REAL routes.ts router over HTTP, on real tables (isolated crm_iso only; throwaway users removed afterwards). Tokens are signed locally.
// World: an admin, two managers, telecallers Yash (the one granted things) and T2 under manager 1, T3 under manager 2, and T4 who is never granted anything.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { signToken } from "../../lib/jwt.js";
import { Role, UserStatus } from "../../../generated/prisma/enums.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import { requestId } from "../../middlewares/requestId.js";
import routes from "../../routes.js";

if (!/127\.0\.0\.1:5544\/crm_iso$/.test(process.env.DATABASE_URL ?? "")) throw new Error("GUARD: this test only runs against the isolated database");

const tag = randomUUID().slice(0, 6);
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
let server: Server;
let base = "";

async function makeUser(key: string, role: Role, reportingManagerId?: string) {
  const username = `tl-${tag}-${key}`;
  const u = await prisma.user.create({ data: { name: `TL ${key} ${tag}`, username, role, ...(reportingManagerId ? { reportingManagerId } : {}) }, select: { id: true } });
  ids[key] = u.id;
  tokens[key] = signToken({ sub: u.id, role, username } as never);
}

async function call(who: string | null, method: string, path: string, opts: { section?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}),
      ...(opts.section ? { "X-Access-Section": opts.section } : {}),
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* csv / stream */ }
  return { status: res.status, json };
}
const setAccess = (sections: string[], who = "admin", target = "yash") => call(who, "PUT", `/admin/salespersons/${ids[target]}/access`, { body: { sections } });
const stored = async () => (await prisma.userSectionAccess.findMany({ where: { userId: ids.yash }, select: { section: true }, orderBy: { section: "asc" } })).map((r) => r.section);
const mine = (r: { json: any }) => (r.json.data.salespeople as { id: string }[]).map((p) => p.id);
const TODAY = "2026-11-11";
const people = (r: { json: any }) => new Set<string>((r.json.data.employees as any[]).map((e) => e.userId ?? e.id ?? e.user?.id));

before(async () => {
  await makeUser("admin", Role.ADMIN);
  await makeUser("hr", Role.HR);
  await makeUser("m1", Role.MANAGER);
  await makeUser("m2", Role.MANAGER);
  await makeUser("yash", Role.SALESPERSON, undefined);
  await prisma.user.update({ where: { id: ids.yash }, data: { reportingManagerId: ids.m1 } });
  await makeUser("t2", Role.SALESPERSON, ids.m1);
  await makeUser("t3", Role.SALESPERSON, ids.m2);
  await makeUser("t4", Role.SALESPERSON, ids.m2);
  const app = express();
  app.use(express.json());
  app.use(requestId);
  app.use("/api", routes);
  app.use(errorHandler);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  const all = Object.values(ids);
  await prisma.userSectionAccess.deleteMany({ where: { userId: { in: all } } });
  await prisma.user.deleteMany({ where: { id: { in: all } } }); // cascades their rows; nothing else was created
  await prisma.$disconnect();
});

describe("Admin grants and revokes", () => {
  it("the catalog the Users screen builds its checkboxes from is the enforced list (Admin only)", async () => {
    const r = await call("admin", "GET", "/admin/access/sections");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data.map((s: { key: string }) => s.key), ["dashboard", "reports", "attendance", "attendance-calendar", "orders-dashboard", "performance-matrix"]);
    for (const who of ["hr", "m1", "yash"]) assert.equal((await call(who, "GET", "/admin/access/sections")).status, 403, who);
    assert.equal((await call(null, "GET", "/admin/access/sections")).status, 401);
  });

  it("Admin grants Dashboard to one telecaller; it is stored, shown on the Users list and carried in that telecaller's own profile", async () => {
    const r = await setAccess(["dashboard"]);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.data.sections, ["dashboard"]);
    assert.deepEqual(await stored(), ["dashboard"]);
    assert.equal((await prisma.userSectionAccess.findFirstOrThrow({ where: { userId: ids.yash } })).grantedById, ids.admin);

    const get = await call("admin", "GET", `/admin/salespersons/${ids.yash}/access`);
    assert.deepEqual(get.json.data.sections, ["dashboard"]);
    const list = await call("admin", "GET", "/admin/salespersons");
    const row = list.json.data.find((u: { id: string }) => u.id === ids.yash);
    assert.deepEqual(row.sectionAccess, ["dashboard"]);
    assert.deepEqual(list.json.data.find((u: { id: string }) => u.id === ids.t4).sectionAccess, []);

    const me = await call("yash", "GET", "/auth/me");
    assert.equal(me.json.data.role, "SALESPERSON", "still a telecaller");
    assert.deepEqual(me.json.data.sectionAccess, ["dashboard"]);
    assert.deepEqual((await call("t4", "GET", "/auth/me")).json.data.sectionAccess, []);
    assert.deepEqual((await call("admin", "GET", "/auth/me")).json.data.sectionAccess, [], "an admin carries none (they already see everything)");
  });

  it("Admin sets a different combination (replace, not add): extra sections are added, removed ones go, kept ones keep their row", async () => {
    const before = await prisma.userSectionAccess.findFirstOrThrow({ where: { userId: ids.yash, section: "dashboard" } });
    await setAccess(["dashboard", "reports", "attendance"]);
    assert.deepEqual(await stored(), ["attendance", "dashboard", "reports"]);
    const kept = await prisma.userSectionAccess.findFirstOrThrow({ where: { userId: ids.yash, section: "dashboard" } });
    assert.equal(kept.createdAt.getTime(), before.createdAt.getTime(), "an unchanged grant is not rewritten");

    const r = await setAccess(["reports", "attendance-calendar", "reports"]);
    assert.deepEqual(r.json.data.sections, ["attendance-calendar", "reports"], "duplicates collapse");
    assert.deepEqual(await stored(), ["attendance-calendar", "reports"]);
  });

  it("only an Admin may change access - a telecaller cannot grant themselves anything, nor can a manager or HR", async () => {
    for (const who of ["yash", "t2", "m1", "hr"]) {
      const r = await setAccess(["reports", "dashboard", "attendance"], who);
      assert.equal(r.status, 403, who);
    }
    assert.deepEqual(await stored(), ["attendance-calendar", "reports"], "nothing changed");
    assert.equal((await call(null, "PUT", `/admin/salespersons/${ids.yash}/access`, { body: { sections: [] } })).status, 401);
  });

  it("bad input stores nothing: unknown or sensitive section names, wrong shapes, a manager or missing user as the target", async () => {
    for (const bad of [["users"], ["reports", "admin"], ["Reports"], ["leads"], ["__proto__"]]) {
      const r = await setAccess(bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal((await call("admin", "PUT", `/admin/salespersons/${ids.yash}/access`, { body: { sections: "reports" } })).status, 400);
    assert.equal((await call("admin", "PUT", `/admin/salespersons/${ids.yash}/access`, { body: { sections: ["reports"], role: "ADMIN" } })).status, 400, "extra keys refused");
    assert.equal((await call("admin", "PUT", `/admin/salespersons/${ids.yash}/access`, { body: {} })).status, 400);
    assert.equal((await setAccess(["reports"], "admin", "m1")).status, 404, "a manager is not a telecaller");
    assert.equal((await call("admin", "PUT", `/admin/salespersons/${randomUUID()}/access`, { body: { sections: [] } })).status, 404);
    assert.deepEqual(await stored(), ["attendance-calendar", "reports"], "still exactly what it was");
  });
});

describe("what a granted telecaller can and cannot reach", () => {
  before(async () => { await setAccess(["dashboard", "reports", "attendance"]); });

  it("Reports/Dashboard: with the grant AND the section named, Yash sees EVERY telecaller's performance across teams; otherwise the endpoint stays closed to him", async () => {
    for (const section of ["reports", "dashboard", "reports,dashboard"]) {
      const r = await call("yash", "GET", `/manager/analytics?from=${TODAY}&to=${TODAY}`, { section });
      assert.equal(r.status, 200, `${section}: ${JSON.stringify(r.json)}`);
      const seen = mine(r);
      for (const k of ["yash", "t2", "t3", "t4"]) assert.ok(seen.includes(ids[k]!), `${section} lists ${k}`);
    }
    assert.equal((await call("yash", "GET", `/manager/analytics?from=${TODAY}&to=${TODAY}`)).status, 403, "no section named");
    assert.equal((await call("yash", "GET", `/manager/analytics?from=${TODAY}&to=${TODAY}`, { section: "orders-dashboard" })).status, 403, "named a section he does not hold");
    const one = await call("yash", "GET", `/manager/analytics/salespersons/${ids.t3}?from=${TODAY}&to=${TODAY}`, { section: "reports" });
    assert.equal(one.status, 200, "drill-down into another team's telecaller");
  });

  it("Attendance: the live board lists everyone, but his own My Attendance calls (no section named) stay his own", async () => {
    const team = await call("yash", "GET", "/attendance/team", { section: "attendance" });
    assert.equal(team.status, 200, JSON.stringify(team.json));
    const members = (team.json.data.members as { userId?: string; id?: string }[]).map((m) => m.userId ?? m.id);
    for (const k of ["yash", "t2", "t3", "t4"]) assert.ok(members.includes(ids[k]), `board lists ${k}`);

    const q = `from=${TODAY}&to=${TODAY}`;
    const own = await call("yash", "GET", `/attendance/records?${q}`);
    assert.equal(own.status, 200);
    const everyone = await call("yash", "GET", `/attendance/records?${q}`, { section: "attendance" });
    assert.equal(everyone.status, 200);
    assert.deepEqual([...people(own)].filter((id) => id !== ids.yash), [], "no section named: only himself");
    assert.ok(people(everyone).size >= 4, "section named: everyone");
    assert.equal((await call("yash", "GET", "/attendance/team")).status, 403, "the board without the section header is still manager-only");
  });

  it("a section he was NOT granted stays closed even when he names it: Orders Dashboard, Performance Matrix, Attendance Calendar", async () => {
    assert.equal((await call("yash", "GET", "/orders-dashboard", { section: "orders-dashboard" })).status, 403);
    assert.equal((await call("yash", "GET", "/performance-matrix", { section: "performance-matrix" })).status, 403);
    const calendar = await call("yash", "GET", `/attendance/records?from=${TODAY}&to=${TODAY}`, { section: "attendance-calendar" });
    assert.deepEqual([...people(calendar)], [ids.yash], "calendar not granted: records stay his own");
  });

  it("a telecaller with no grant is refused everywhere, whatever header he sends", async () => {
    for (const section of ["reports", "dashboard", "attendance", "reports,dashboard,attendance"]) {
      assert.equal((await call("t4", "GET", `/manager/analytics?from=${TODAY}&to=${TODAY}`, { section })).status, 403, section);
      assert.equal((await call("t4", "GET", "/attendance/team", { section })).status, 403, section);
    }
  });

  it("the sensitive Admin actions stay closed to him with three sections granted: users, passwords, deletion, access itself, integrations, writes", async () => {
    const s = "dashboard,reports,attendance";
    const closed: Array<[string, string, unknown?]> = [
      ["GET", "/admin/salespersons"], ["GET", "/admin/managers"], ["GET", "/admin/groups"], ["GET", "/admin/admins"],
      ["PATCH", `/admin/salespersons/${ids.t2}/password`, { password: "hacked-123456" }],
      ["PATCH", `/admin/salespersons/${ids.t2}`, { status: "INACTIVE" }],
      ["DELETE", `/admin/users/${ids.t2}`], ["POST", "/admin/users/bulk-delete", { ids: [ids.t2] }],
      ["PUT", `/admin/salespersons/${ids.yash}/access`, { sections: ["reports"] }], ["GET", "/admin/access/sections"],
      ["POST", "/manager/analytics"], ["PUT", "/attendance/break-limit", { maxConcurrentBreaks: 1 }],
      ["GET", "/integrations"], ["GET", "/health/db"],
    ];
    for (const [method, path, body] of closed) {
      const r = await call("yash", method, path, { section: s, body });
      assert.ok(r.status === 403 || r.status === 404, `${method} ${path} -> ${r.status}`);
    }
    const t2 = await prisma.user.findUniqueOrThrow({ where: { id: ids.t2 }, select: { status: true, passwordHash: true } });
    assert.equal(t2.status, UserStatus.ACTIVE);
    assert.equal(t2.passwordHash, null, "no password was changed");
  });

  it("his own telecaller pages are unchanged: the Dashboard endpoint is still HIS dashboard, even naming the dashboard section", async () => {
    for (const section of [undefined, "dashboard"]) {
      const r = await call("yash", "GET", "/dashboard", { section });
      assert.equal(r.status, 200);
      assert.equal(r.json.data.role, "SALESPERSON", String(section));
    }
    assert.equal((await call("yash", "GET", "/auth/me")).json.data.role, "SALESPERSON");
  });

  it("an inactive telecaller's grants do nothing", async () => {
    await prisma.user.update({ where: { id: ids.yash }, data: { status: UserStatus.INACTIVE } });
    try {
      assert.equal((await call("yash", "GET", `/manager/analytics?from=${TODAY}&to=${TODAY}`, { section: "reports" })).status, 403);
    } finally {
      await prisma.user.update({ where: { id: ids.yash }, data: { status: UserStatus.ACTIVE } });
    }
    assert.equal((await call("yash", "GET", `/manager/analytics?from=${TODAY}&to=${TODAY}`, { section: "reports" })).status, 200, "active again: the grant is back, never lost");
  });
});

describe("revoking", () => {
  it("removing ONE section closes just that one, on the next request, with the same token", async () => {
    await setAccess(["dashboard", "reports", "attendance"]);
    const q = `from=${TODAY}&to=${TODAY}`;
    assert.equal((await call("yash", "GET", `/manager/analytics?${q}`, { section: "reports" })).status, 200);
    await setAccess(["dashboard", "attendance"]);
    assert.equal((await call("yash", "GET", `/manager/analytics?${q}`, { section: "reports" })).status, 403, "reports revoked");
    assert.equal((await call("yash", "GET", `/manager/analytics?${q}`, { section: "dashboard" })).status, 200, "dashboard kept");
    assert.equal((await call("yash", "GET", "/attendance/team", { section: "attendance" })).status, 200, "attendance kept");
    assert.deepEqual((await call("yash", "GET", "/auth/me")).json.data.sectionAccess, ["attendance", "dashboard"]);
  });

  it("revoke all additional access: everything closes, he is a plain telecaller again, and nothing about his account changed", async () => {
    const r = await setAccess([]);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data.sections, []);
    assert.deepEqual(await stored(), []);
    const q = `from=${TODAY}&to=${TODAY}`;
    assert.equal((await call("yash", "GET", `/manager/analytics?${q}`, { section: "dashboard,reports" })).status, 403);
    assert.equal((await call("yash", "GET", "/attendance/team", { section: "attendance" })).status, 403);
    assert.deepEqual((await call("yash", "GET", "/auth/me")).json.data.sectionAccess, []);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: ids.yash }, select: { role: true, status: true, reportingManagerId: true } });
    assert.deepEqual(u, { role: Role.SALESPERSON, status: UserStatus.ACTIVE, reportingManagerId: ids.m1 });
  });

  it("deleting the telecaller removes their grants with them", async () => {
    await makeUser("temp", Role.SALESPERSON, ids.m1);
    await call("admin", "PUT", `/admin/salespersons/${ids.temp}/access`, { body: { sections: ["reports"] } });
    assert.equal(await prisma.userSectionAccess.count({ where: { userId: ids.temp } }), 1);
    await prisma.user.delete({ where: { id: ids.temp } });
    assert.equal(await prisma.userSectionAccess.count({ where: { userId: ids.temp } }), 0);
    delete ids.temp;
  });
});

describe("existing roles are unchanged", () => {
  it("Admin still sees every telecaller; a Manager still sees only their own team; neither needs (or is changed by) the header", async () => {
    const q = `from=${TODAY}&to=${TODAY}`;
    const admin = await call("admin", "GET", `/manager/analytics?${q}`);
    assert.equal(admin.status, 200);
    for (const k of ["yash", "t2", "t3", "t4"]) assert.ok(mine(admin).includes(ids[k]!), k);
    const withHeader = await call("admin", "GET", `/manager/analytics?${q}`, { section: "reports" });
    assert.deepEqual(mine(withHeader).sort(), mine(admin).sort());

    const m1 = await call("m1", "GET", `/manager/analytics?${q}`, { section: "reports" });
    assert.equal(m1.status, 200);
    assert.deepEqual(mine(m1).sort(), [ids.yash, ids.t2].sort(), "manager 1: own team only");
  });

  it("HR and a telecaller without grants still cannot reach Reports; the Admin pages stay Admin-only", async () => {
    const q = `from=${TODAY}&to=${TODAY}`;
    assert.equal((await call("hr", "GET", `/manager/analytics?${q}`, { section: "reports" })).status, 403);
    assert.equal((await call("t2", "GET", `/manager/analytics?${q}`)).status, 403);
    assert.equal((await call("m1", "GET", "/admin/salespersons")).status, 403);
    assert.equal((await call("admin", "GET", "/admin/salespersons")).status, 200);
  });
});
