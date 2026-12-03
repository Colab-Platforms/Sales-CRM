// Follow-up reminders (/tasks) over HTTP through the REAL router, on real tables. ISOLATED database only (the suite refuses to run elsewhere); removes everything it creates.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import { signToken } from "../../lib/jwt.js";
import { Role, TaskStatus, TaskType } from "../../../generated/prisma/enums.js";
import { errorHandler } from "../../middlewares/errorHandler.js";
import { requestId } from "../../middlewares/requestId.js";
import tasksRoutes from "./tasks.routes.js";
import { MIN_GAP_MS } from "./tasks.followup.js";

const tag = randomUUID().slice(0, 6);
let server: Server;
let base = "";
const users: Record<string, { id: string }> = {};
const tokens: Record<string, string> = {};
const leadIds: string[] = [];
const minutes = (n: number) => new Date(Date.now() + n * 60_000);

async function makeUser(key: string, role: Role) {
  const username = `tk-${tag}-${key}`;
  const u = await prisma.user.create({ data: { name: `TK ${key}`, username, role }, select: { id: true } });
  users[key] = u;
  tokens[key] = signToken({ sub: u.id, role, username } as never);
}
async function makeLead(n: number) {
  const l = await prisma.lead.create({ data: { leadNumber: `TK-${tag}-${n}`, firstName: `Lead${n}` }, select: { id: true } });
  leadIds.push(l.id);
  return l.id;
}
const makeTask = (assignee: string, leadId: string, over: Partial<{ type: TaskType; status: TaskStatus; at: Date | null }> = {}) =>
  prisma.task.create({
    data: { leadId, assignedToId: users[assignee]!.id, type: over.type ?? TaskType.FOLLOW_UP, status: over.status ?? TaskStatus.PENDING, title: "t", scheduledAt: over.at === undefined ? minutes(60) : over.at },
    select: { id: true },
  });
const api = async (who: string | null, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json: any = null;
  try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json };
};

before(async () => {
  const rows = await prisma.$queryRaw<{ current_database: string }[]>`select current_database()::text as current_database`;
  if (rows[0]?.current_database !== "crm_iso") throw new Error(`GUARD: only runs on crm_iso (got ${rows[0]?.current_database})`);
  await makeUser("sales", Role.SALESPERSON);
  await makeUser("sales2", Role.SALESPERSON);
  await makeUser("manager", Role.MANAGER);
  await makeUser("admin", Role.ADMIN);
  await makeUser("hr", Role.HR);
  await makeUser("recruiter", Role.RECRUITER);
  const app = express();
  app.use(requestId);
  app.use(express.json());
  app.use("/tasks", tasksRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  const userIds = Object.values(users).map((u) => u.id);
  await prisma.task.deleteMany({ where: { assignedToId: { in: userIds } } });
  await prisma.lead.deleteMany({ where: { id: { in: leadIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.$disconnect();
});

describe("tasks: who may call", () => {
  it("no token -> 401; HR and Recruiter -> 403; Admin, Manager, Salesperson -> 200", async () => {
    assert.equal((await api(null, "GET", "/tasks/follow-ups")).status, 401);
    assert.equal((await api("hr", "GET", "/tasks/follow-ups")).status, 403);
    assert.equal((await api("recruiter", "GET", "/tasks/follow-ups")).status, 403);
    for (const who of ["admin", "manager", "sales"]) assert.equal((await api(who, "GET", "/tasks/follow-ups")).status, 200, who);
  });
});

describe("tasks: GET /follow-ups", () => {
  it("returns only my pending CALLBACK/FOLLOW_UP reminders due within ~36h, soonest first", async () => {
    const l = [await makeLead(1), await makeLead(2), await makeLead(3), await makeLead(4), await makeLead(5), await makeLead(6), await makeLead(7)];
    const later = await makeTask("sales", l[0]!, { at: minutes(300) });
    const sooner = await makeTask("sales", l[1]!, { type: TaskType.CALLBACK, at: minutes(30) });
    await makeTask("sales", l[2]!, { at: minutes(37 * 60) }); // beyond the 36h lookahead
    await makeTask("sales", l[3]!, { type: TaskType.CALL, at: minutes(30) }); // not a follow-up kind
    await makeTask("sales", l[4]!, { status: TaskStatus.COMPLETED, at: minutes(30) }); // closed
    await makeTask("sales", l[5]!, { at: null }); // no time
    await makeTask("sales2", l[6]!, { at: minutes(30) }); // someone else's
    const res = await api("sales", "GET", "/tasks/follow-ups");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data.map((t: { id: string }) => t.id), [sooner.id, later.id]);
    assert.equal(res.json.data[0].lead.leadNumber, `TK-${tag}-2`);
  });

  it("a manager is not pinged for their team's reminders", async () => {
    const res = await api("manager", "GET", "/tasks/follow-ups");
    assert.deepEqual(res.json.data, []);
  });

  it("an overdue pending reminder is still returned (it is due, not lost)", async () => {
    const t = await makeTask("sales2", await makeLead(8), { at: minutes(-120) });
    const res = await api("sales2", "GET", "/tasks/follow-ups");
    assert.ok(res.json.data.some((x: { id: string }) => x.id === t.id));
  });
});

describe("tasks: PATCH /:id/complete", () => {
  it("completes my reminder, stamps completedAt, and it leaves the list", async () => {
    const t = await makeTask("admin", await makeLead(10));
    const res = await api("admin", "PATCH", `/tasks/${t.id}/complete`);
    assert.equal(res.status, 200);
    const row = await prisma.task.findUniqueOrThrow({ where: { id: t.id } });
    assert.equal(row.status, TaskStatus.COMPLETED);
    assert.ok(row.completedAt);
    assert.ok(!(await api("admin", "GET", "/tasks/follow-ups")).json.data.some((x: { id: string }) => x.id === t.id));
  });

  it("completing twice -> 409 (already closed)", async () => {
    const t = await makeTask("admin", await makeLead(11));
    assert.equal((await api("admin", "PATCH", `/tasks/${t.id}/complete`)).status, 200);
    assert.equal((await api("admin", "PATCH", `/tasks/${t.id}/complete`)).status, 409);
  });

  it("someone else's reminder looks like a missing one (404) and stays pending - even for an admin", async () => {
    const t = await makeTask("sales", await makeLead(12));
    assert.equal((await api("sales2", "PATCH", `/tasks/${t.id}/complete`)).status, 404);
    assert.equal((await api("admin", "PATCH", `/tasks/${t.id}/complete`)).status, 404);
    assert.equal((await prisma.task.findUniqueOrThrow({ where: { id: t.id } })).status, TaskStatus.PENDING);
  });

  it("bad id -> 400; unknown id -> 404", async () => {
    assert.equal((await api("sales", "PATCH", "/tasks/not-a-uuid/complete")).status, 400);
    assert.equal((await api("sales", "PATCH", `/tasks/${randomUUID()}/complete`)).status, 404);
  });
});

describe("tasks: PATCH /:id/snooze", () => {
  it("moves the reminder about N minutes from now", async () => {
    const t = await makeTask("sales", await makeLead(20), { at: minutes(5) });
    const res = await api("sales", "PATCH", `/tasks/${t.id}/snooze`, { minutes: 90 });
    assert.equal(res.status, 200);
    const at = new Date(res.json.data.scheduledAt).getTime();
    assert.ok(Math.abs(at - minutes(90).getTime()) < 60_000, `scheduledAt ${new Date(at).toISOString()} should be ~90 min from now`);
  });

  it("rejects 0, over a day, non-numeric and missing minutes (400) and changes nothing", async () => {
    const original = minutes(10);
    const t = await makeTask("sales", await makeLead(21), { at: original });
    for (const body of [{ minutes: 0 }, { minutes: 1441 }, { minutes: "abc" }, { minutes: 1.5 }, { minutes: -5 }, {}]) {
      assert.equal((await api("sales", "PATCH", `/tasks/${t.id}/snooze`, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await prisma.task.findUniqueOrThrow({ where: { id: t.id } })).scheduledAt?.getTime(), original.getTime());
  });

  it("boundaries 1 and 1440 minutes are accepted", async () => {
    const t = await makeTask("sales", await makeLead(22));
    assert.equal((await api("sales", "PATCH", `/tasks/${t.id}/snooze`, { minutes: 1 })).status, 200);
    assert.equal((await api("sales", "PATCH", `/tasks/${t.id}/snooze`, { minutes: 1440 })).status, 200);
  });

  it("if another lead already holds that time, it is pushed at least 5 minutes clear instead of failing", async () => {
    const holder = await makeTask("sales2", await makeLead(23), { at: minutes(200) });
    const mover = await makeTask("sales2", await makeLead(24), { at: minutes(5) });
    const res = await api("sales2", "PATCH", `/tasks/${mover.id}/snooze`, { minutes: 200 });
    assert.equal(res.status, 200);
    const heldAt = (await prisma.task.findUniqueOrThrow({ where: { id: holder.id } })).scheduledAt!.getTime();
    const movedAt = new Date(res.json.data.scheduledAt).getTime();
    assert.ok(Math.abs(movedAt - heldAt) >= MIN_GAP_MS, `moved reminder ${Math.round((movedAt - heldAt) / 1000)}s from the other one; need >= ${MIN_GAP_MS / 1000}s`);
  });

  it("snoozing someone else's or a closed reminder is refused (404 / 409)", async () => {
    const mine = await makeTask("sales", await makeLead(25));
    const done = await makeTask("sales", await makeLead(26), { status: TaskStatus.COMPLETED });
    assert.equal((await api("sales2", "PATCH", `/tasks/${mine.id}/snooze`, { minutes: 10 })).status, 404);
    assert.equal((await api("sales", "PATCH", `/tasks/${done.id}/snooze`, { minutes: 10 })).status, 409);
  });
});
