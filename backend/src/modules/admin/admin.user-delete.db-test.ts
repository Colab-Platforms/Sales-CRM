// Admin soft delete of users on the ISOLATED test database (guarded runner only). Every user, lead and group is synthetic and removed afterwards.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";
import { prisma } from "../../lib/prisma.js";
import { Role, UserStatus } from "../../../generated/prisma/enums.js";
import { hashPassword } from "../../lib/password.js";
import { signToken } from "../../lib/jwt.js";
import { requireAuth } from "../../middlewares/auth.js";
import AdminService from "./admin.service.js";
import adminRoutes from "./admin.routes.js";

const svc = new AdminService();
const tag = () => randomUUID().slice(0, 8);
const users: string[] = [];
const groups: string[] = [];
const leads: string[] = [];

async function mk(role: Role, extra: { username?: string; reportingManagerId?: string } = {}) {
  const u = await prisma.user.create({
    data: { name: `Synthetic ${role} ${tag()}`, username: extra.username ?? `u-${tag()}`, email: `${tag()}@example.invalid`, role, status: UserStatus.ACTIVE, passwordHash: await hashPassword("pw-123456"), reportingManagerId: extra.reportingManagerId },
  });
  users.push(u.id);
  return u;
}
after(async () => {
  await prisma.groupMember.deleteMany({ where: { groupId: { in: groups } } });
  await prisma.lead.deleteMany({ where: { id: { in: leads } } });
  await prisma.group.deleteMany({ where: { id: { in: groups } } });
  await prisma.refreshToken.deleteMany({ where: { userId: { in: users } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
});
const reason = (r: { refused: Array<{ id: string; reason: string }> }, id: string) => r.refused.find((x) => x.id === id)?.reason;

describe("admin soft delete: data and identity", () => {
  it("keeps the row, its id and every historical link; frees and rewrites the username; clears email and password; revokes sessions", async () => {
    const admin = await mk(Role.ADMIN);
    const sp = await mk(Role.SALESPERSON, { username: "x".repeat(50) });
    const lead = await prisma.lead.create({ data: { leadNumber: `L-${tag()}`, firstName: "Kept", mobile: "9000000001", normalizedMobile: "+919000000001", ownerId: sp.id }, select: { id: true } });
    leads.push(lead.id);
    await prisma.refreshToken.create({ data: { userId: sp.id, tokenHash: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""), familyId: randomUUID(), expiresAt: new Date(Date.now() + 86400000) } });

    const out = await svc.deleteUsers(admin.id, [sp.id]);
    assert.deepEqual(out.deleted.map((d) => d.id), [sp.id]);
    assert.deepEqual(out.refused, []);

    const row = await prisma.user.findUniqueOrThrow({ where: { id: sp.id } });
    assert.equal(row.status, UserStatus.DELETED);
    assert.ok(row.deletedAt);
    assert.equal(row.username, `deleted_${sp.id.slice(0, 8)}_${"x".repeat(50)}`.slice(0, 50));
    assert.equal(row.username.length, 50);
    assert.equal(row.email, null);
    assert.equal(row.passwordHash, null);
    assert.equal(row.name, sp.name, "name is kept so history still reads correctly");
    assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).ownerId, sp.id, "lead ownership is untouched");
    assert.equal(await prisma.refreshToken.count({ where: { userId: sp.id, revokedAt: null } }), 0, "every refresh token is revoked");

    const reused = await mk(Role.SALESPERSON, { username: sp.username });
    assert.equal(reused.username, sp.username, "the original username can be used again");
    assert.notEqual(reused.id, sp.id);
  });

  it("a deleted account cannot use its old access token (requireAuth), while an active one still can", async () => {
    const admin = await mk(Role.ADMIN);
    const sp = await mk(Role.SALESPERSON);
    const token = signToken({ sub: sp.id, role: Role.SALESPERSON, username: sp.username });
    const run = (t: string) => new Promise<unknown>((resolve) => { void requireAuth({ headers: { authorization: `Bearer ${t}` } } as never, {} as never, (e?: unknown) => resolve(e)); });
    assert.equal(await run(token), undefined, "active user passes");
    await svc.deleteUsers(admin.id, [sp.id]);
    const err = (await run(token)) as { statusCode?: number } | undefined;
    assert.equal(err?.statusCode, 401);
  });

  it("deleted users leave the lists and cannot be edited or have their password reset", async () => {
    const admin = await mk(Role.ADMIN);
    const sp = await mk(Role.SALESPERSON);
    const mgr = await mk(Role.MANAGER);
    const hr = await mk(Role.HR);
    await svc.deleteUsers(admin.id, [sp.id, mgr.id, hr.id]);
    assert.ok(!(await svc.listSalespersons()).some((u) => u.id === sp.id));
    assert.ok(!(await svc.listManagers()).some((u) => u.id === mgr.id));
    assert.ok(!(await svc.listHr()).some((u) => u.id === hr.id));
    await assert.rejects(svc.updateSalesperson(sp.id, { status: "ACTIVE" } as never), (e: { statusCode?: number }) => e.statusCode === 404);
    await assert.rejects(svc.resetManagerPassword(mgr.id, "new-pass-123"), (e: { statusCode?: number }) => e.statusCode === 404);
    await assert.rejects(svc.resetHrPassword(hr.id, "new-pass-123"), (e: { statusCode?: number }) => e.statusCode === 404);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: sp.id } })).status, UserStatus.DELETED, "not reactivated");
  });

  it("a deleted group member disappears from the group's member list but keeps their membership row", async () => {
    const admin = await mk(Role.ADMIN);
    const mgr = await mk(Role.MANAGER);
    const sp = await mk(Role.SALESPERSON, { reportingManagerId: mgr.id });
    const g = await prisma.group.create({ data: { name: `G-${tag()}`, managerId: mgr.id } });
    groups.push(g.id);
    await prisma.groupMember.create({ data: { groupId: g.id, userId: sp.id, joinedAt: new Date() } });
    await svc.deleteUsers(admin.id, [sp.id]);
    const got = await svc.getGroupById(g.id);
    assert.equal(got?.members.length, 0);
    assert.equal(await prisma.groupMember.count({ where: { groupId: g.id, userId: sp.id } }), 1);
  });
});

describe("admin soft delete: protections and partial results", () => {
  it("refuses self, unknown and already-deleted users with a reason each, and still deletes the rest", async () => {
    const admin = await mk(Role.ADMIN);
    await mk(Role.ADMIN);
    const ok = await mk(Role.SALESPERSON);
    const gone = await mk(Role.SALESPERSON);
    await svc.deleteUsers(admin.id, [gone.id]);
    const unknown = randomUUID();
    const out = await svc.deleteUsers(admin.id, [admin.id, unknown, gone.id, ok.id, ok.id]);
    assert.deepEqual(out.deleted.map((d) => d.id), [ok.id]);
    assert.match(reason(out, admin.id)!, /own account/);
    assert.match(reason(out, unknown)!, /not found/i);
    assert.match(reason(out, gone.id)!, /Already deleted/);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).status, UserStatus.ACTIVE);
  });

  it("never deletes the last active Admin", async () => {
    const target = await mk(Role.ADMIN);
    const others = await prisma.user.findMany({ where: { role: Role.ADMIN, status: UserStatus.ACTIVE, id: { not: target.id } }, select: { id: true } });
    await prisma.user.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { status: UserStatus.INACTIVE } });
    try {
      const out = await svc.deleteUsers(randomUUID(), [target.id]);
      assert.equal(out.deleted.length, 0);
      assert.match(reason(out, target.id)!, /last active Admin/);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).status, UserStatus.ACTIVE);
    } finally {
      await prisma.user.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { status: UserStatus.ACTIVE } });
    }
  });

  it("refuses a Manager with active direct reports or group members, but allows them when the whole team is deleted too", async () => {
    const admin = await mk(Role.ADMIN);
    const mgr = await mk(Role.MANAGER);
    const sp = await mk(Role.SALESPERSON, { reportingManagerId: mgr.id });
    const g = await prisma.group.create({ data: { name: `G-${tag()}`, managerId: mgr.id } });
    groups.push(g.id);
    await prisma.groupMember.create({ data: { groupId: g.id, userId: sp.id, joinedAt: new Date() } });
    const first = await svc.deleteUsers(admin.id, [mgr.id]);
    assert.equal(first.deleted.length, 0);
    assert.match(reason(first, mgr.id)!, /Reassign their team first/);
    const both = await svc.deleteUsers(admin.id, [mgr.id, sp.id]);
    assert.deepEqual(both.deleted.map((d) => d.id).sort(), [mgr.id, sp.id].sort());
    assert.equal((await prisma.group.findUniqueOrThrow({ where: { id: g.id } })).managerId, mgr.id, "the group still points at its manager");
  });

  it("a database failure part-way deletes nobody (one transaction)", async () => {
    const admin = await mk(Role.ADMIN);
    const a = await mk(Role.SALESPERSON);
    const b = await mk(Role.SALESPERSON);
    // occupy the exact name b's rewrite will take, so the second update fails inside the transaction
    await mk(Role.SALESPERSON, { username: `deleted_${b.id.slice(0, 8)}_${b.username}`.slice(0, 50) });
    await assert.rejects(svc.deleteUsers(admin.id, [a.id, b.id]));
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: a.id } })).status, UserStatus.ACTIVE);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: b.id } })).status, UserStatus.ACTIVE);
  });
});

describe("admin soft delete: HTTP authorization and validation", () => {
  async function api(method: string, path: string, token: string | null, body?: unknown) {
    const app = express();
    app.use(express.json());
    app.use("/api/admin", adminRoutes);
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/admin${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: (await res.json().catch(() => ({}))) as { data?: { deleted: unknown[]; refused: unknown[] } } };
    } finally {
      server.close();
    }
  }
  it("only an Admin may delete; anonymous is 401, Manager/HR/Salesperson 403; input is validated (1-100 uuids)", async () => {
    const admin = await mk(Role.ADMIN);
    await mk(Role.ADMIN);
    const victim = await mk(Role.SALESPERSON);
    const tok = (u: { id: string; username: string }, role: Role) => signToken({ sub: u.id, role, username: u.username });
    const manager = await mk(Role.MANAGER);
    const hr = await mk(Role.HR);
    assert.equal((await api("POST", "/users/bulk-delete", null, { ids: [victim.id] })).status, 401);
    for (const [u, role] of [[manager, Role.MANAGER], [hr, Role.HR], [victim, Role.SALESPERSON]] as const) {
      assert.equal((await api("POST", "/users/bulk-delete", tok(u, role), { ids: [victim.id] })).status, 403);
      assert.equal((await api("DELETE", `/users/${victim.id}`, tok(u, role))).status, 403);
    }
    const t = tok(admin, Role.ADMIN);
    assert.equal((await api("POST", "/users/bulk-delete", t, { ids: [] })).status, 400);
    assert.equal((await api("POST", "/users/bulk-delete", t, { ids: ["nope"] })).status, 400);
    assert.equal((await api("POST", "/users/bulk-delete", t, { ids: Array.from({ length: 101 }, () => randomUUID()) })).status, 400);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: victim.id } })).status, UserStatus.ACTIVE, "nothing was deleted by the refused calls");
    assert.equal((await api("DELETE", `/users/${admin.id}`, t)).status, 409, "deleting yourself is refused");
    const ok = await api("POST", "/users/bulk-delete", t, { ids: [victim.id, admin.id] });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.data?.deleted.length, 1);
    assert.equal(ok.json.data?.refused.length, 1);
    assert.equal((await api("DELETE", `/users/${randomUUID()}`, t)).status, 404);
  });
});
