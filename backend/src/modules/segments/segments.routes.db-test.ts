// Campaign segments (/segments) over HTTP through the REAL router, on real tables. ISOLATED database only; removes everything it creates.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { signToken } from "../../lib/jwt.js";
import { Role } from "../../../generated/prisma/enums.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import { requestId } from "../../middlewares/requestId.js";
import segmentRoutes from "./segments.routes.js";

const tag = randomUUID().slice(0, 6);
let server: Server;
let base = "";
const users: Record<string, { id: string }> = {};
const tokens: Record<string, string> = {};
const segmentIds: string[] = [];
const leadIds: string[] = [];
const nm = (s: string) => `Seg ${tag} ${s}`;

async function makeUser(key: string, role: Role) {
  const username = `sg-${tag}-${key}`;
  const u = await prisma.user.create({ data: { name: `SG ${key}`, username, role }, select: { id: true } });
  users[key] = u;
  tokens[key] = signToken({ sub: u.id, role, username } as never);
}
const api = async (who: string | null, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json: any = null;
  try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json };
};
const create = async (name: string, color?: string) => {
  const r = await api("admin", "POST", "/segments", { name, ...(color ? { color } : {}) });
  if (r.json?.data?.id) segmentIds.push(r.json.data.id);
  return r;
};

before(async () => {
  const rows = await prisma.$queryRaw<{ current_database: string }[]>`select current_database()::text as current_database`;
  if (rows[0]?.current_database !== "crm_iso") throw new Error(`GUARD: only runs on crm_iso (got ${rows[0]?.current_database})`);
  for (const [k, r] of [["admin", Role.ADMIN], ["mgr", Role.MANAGER], ["mgr2", Role.MANAGER], ["sales", Role.SALESPERSON], ["hr", Role.HR], ["rec", Role.RECRUITER]] as const) await makeUser(k, r);
  const app = express();
  app.use(requestId);
  app.use(express.json());
  app.use("/segments", segmentRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await prisma.leadSegment.deleteMany({ where: { OR: [{ segmentId: { in: segmentIds } }, { leadId: { in: leadIds } }] } });
  await prisma.segment.deleteMany({ where: { id: { in: segmentIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.user.deleteMany({ where: { id: { in: Object.values(users).map((u) => u.id) } } });
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.$disconnect();
});

describe("segments: who may do what", () => {
  it("read: Admin/Manager/Salesperson; not HR, Recruiter or anonymous", async () => {
    assert.equal((await api(null, "GET", "/segments")).status, 401);
    for (const who of ["hr", "rec"]) assert.equal((await api(who, "GET", "/segments")).status, 403, who);
    for (const who of ["admin", "mgr", "sales"]) assert.equal((await api(who, "GET", "/segments")).status, 200, who);
  });
  it("write (create / rename / archive / delete): Admin only", async () => {
    const seg = (await create(nm("perm"))).json.data;
    for (const who of ["mgr", "sales", "hr", "rec"]) {
      assert.equal((await api(who, "POST", "/segments", { name: nm(`x-${who}`) })).status, 403, `create ${who}`);
      assert.equal((await api(who, "PATCH", `/segments/${seg.id}`, { name: "hacked" })).status, 403, `patch ${who}`);
      assert.equal((await api(who, "DELETE", `/segments/${seg.id}`)).status, 403, `delete ${who}`);
    }
    assert.equal((await api("sales", "GET", `/segments/${seg.id}`)).status, 403, "stats are Admin/Manager only");
    assert.equal((await api("mgr", "GET", `/segments/${seg.id}`)).status, 200);
  });
});

describe("segments: create", () => {
  it("creates with default colour, collapses whitespace in the name", async () => {
    const r = await create(`  ${nm("Spaced")}   Out  `);
    assert.equal(r.status, 201);
    assert.equal(r.json.data.name, `${nm("Spaced")} Out`);
    assert.equal(r.json.data.color, "#6366f1");
    assert.equal(r.json.data.isActive, true);
    assert.equal(r.json.data.isSystem, false);
  });
  it("a duplicate differing only by case or spacing is refused (409)", async () => {
    await create(nm("Dupe Name"));
    assert.equal((await create(nm("DUPE   name").toUpperCase())).status, 409);
    assert.equal((await create(`${nm("dupe")}  name`)).status, 409);
  });
  it("validates name and colour (400)", async () => {
    for (const body of [{}, { name: "" }, { name: "   " }, { name: "x".repeat(101) }, { name: nm("c1"), color: "red" }, { name: nm("c2"), color: "#12345" }, { name: nm("c3"), color: "#GGGGGG" }, { name: nm("ex"), extra: 1 }]) {
      assert.equal((await api("admin", "POST", "/segments", body)).status, 400, JSON.stringify(body).slice(0, 50));
    }
  });
});

describe("segments: update", () => {
  it("renames, recolours, archives; rename to an existing name -> 409; rename to own name is fine", async () => {
    const a = (await create(nm("Upd A"))).json.data;
    const b = (await create(nm("Upd B"))).json.data;
    assert.equal((await api("admin", "PATCH", `/segments/${a.id}`, { name: nm("Upd B") })).status, 409);
    assert.equal((await api("admin", "PATCH", `/segments/${a.id}`, { name: nm("upd a") })).status, 200, "same key, new casing");
    const r = await api("admin", "PATCH", `/segments/${b.id}`, { color: "#00ff00", isActive: false });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.color, "#00ff00");
    assert.equal(r.json.data.isActive, false);
  });
  it("empty body, unknown field, bad id and unknown id are refused", async () => {
    const a = (await create(nm("Upd C"))).json.data;
    assert.equal((await api("admin", "PATCH", `/segments/${a.id}`, {})).status, 400);
    assert.equal((await api("admin", "PATCH", `/segments/${a.id}`, { isSystem: true })).status, 400);
    assert.equal((await api("admin", "PATCH", "/segments/not-a-guid", { name: "x" })).status, 400);
    assert.equal((await api("admin", "PATCH", `/segments/${randomUUID()}`, { name: nm("ghost") })).status, 404);
  });
});

describe("segments: listing", () => {
  it("inactive ones are hidden from everyone but an Admin who asks; Manager/Salesperson never see them", async () => {
    const s = (await create(nm("Hidden"))).json.data;
    await api("admin", "PATCH", `/segments/${s.id}`, { isActive: false });
    const has = async (who: string, q: string) => (await api(who, "GET", `/segments${q}`)).json.data.some((x: { id: string }) => x.id === s.id);
    assert.equal(await has("admin", ""), false);
    assert.equal(await has("admin", "?includeInactive=true"), true);
    assert.equal(await has("mgr", "?includeInactive=true"), false);
    assert.equal(await has("sales", "?includeInactive=true"), false);
  });
  it("a salesperson gets no counts; a manager's counts only cover leads assigned to them", async () => {
    const s = (await create(nm("Counted"))).json.data;
    const mk = async (n: number, data: Record<string, unknown>) => {
      const l = await prisma.lead.create({ data: { leadNumber: `SG-${tag}-${n}`, firstName: `L${n}`, ...data } as never, select: { id: true } });
      leadIds.push(l.id);
      await prisma.leadSegment.create({ data: { leadId: l.id, segmentId: s.id } });
    };
    await mk(1, { assignedManagerId: users.mgr!.id });
    await mk(2, { assignedManagerId: users.mgr!.id, ownerId: users.sales!.id });
    await mk(3, { assignedManagerId: users.mgr2!.id });
    await mk(4, {});
    const find = (rows: any[]) => rows.find((x) => x.id === s.id);
    assert.equal(find((await api("sales", "GET", "/segments?counts=true")).json.data).counts, null);
    assert.deepEqual(find((await api("admin", "GET", "/segments?counts=true")).json.data).counts, { total: 4, assigned: 3, unassigned: 1, withManagerOnly: 2, withSalesperson: 1 });
    assert.deepEqual(find((await api("mgr", "GET", "/segments?counts=true")).json.data).counts, { total: 2, assigned: 2, unassigned: 0, withManagerOnly: 1, withSalesperson: 1 });
    assert.deepEqual((await api("mgr", "GET", `/segments/${s.id}`)).json.data.counts, { total: 2, assigned: 2, unassigned: 0, withManagerOnly: 1, withSalesperson: 1 });
    assert.equal(find((await api("mgr2", "GET", "/segments?counts=true")).json.data).counts.total, 1);
  });
});

describe("segments: delete", () => {
  it("an empty segment is deleted; one with leads is refused (409) and must be archived instead", async () => {
    const empty = (await create(nm("DelEmpty"))).json.data;
    assert.equal((await api("admin", "DELETE", `/segments/${empty.id}`)).status, 200);
    assert.equal((await api("admin", "GET", `/segments/${empty.id}`)).status, 404);
    const full = (await create(nm("DelFull"))).json.data;
    const l = await prisma.lead.create({ data: { leadNumber: `SG-${tag}-del`, firstName: "Del" }, select: { id: true } });
    leadIds.push(l.id);
    await prisma.leadSegment.create({ data: { leadId: l.id, segmentId: full.id } });
    const r = await api("admin", "DELETE", `/segments/${full.id}`);
    assert.equal(r.status, 409);
    assert.match(r.json.message, /1 lead/);
    assert.equal((await api("admin", "PATCH", `/segments/${full.id}`, { isActive: false })).status, 200);
  });
  it("a built-in (system) segment cannot be deleted; unknown id -> 404", async () => {
    const system = await prisma.segment.findFirst({ where: { isSystem: true }, select: { id: true } });
    if (system) assert.equal((await api("admin", "DELETE", `/segments/${system.id}`)).status, 409);
    assert.equal((await api("admin", "DELETE", `/segments/${randomUUID()}`)).status, 404);
  });
});
