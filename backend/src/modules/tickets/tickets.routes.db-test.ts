// Support tickets (/tickets) over HTTP through the REAL router, on real tables. ISOLATED database only; removes everything it creates.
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
import ticketsRoutes from "./tickets.routes.js";

const tag = randomUUID().slice(0, 6);
let server: Server;
let base = "";
const users: Record<string, { id: string }> = {};
const tokens: Record<string, string> = {};
const good = { category: "TECHNICAL_BUG", priority: "HIGH", subject: "Cannot open leads", description: "The leads page spins forever after login." };
const ok = (status: number) => status === 200 || status === 201;

async function makeUser(key: string, role: Role, reportingManagerId?: string) {
  const username = `tkt-${tag}-${key}`;
  const u = await prisma.user.create({ data: { name: `TKT ${key}`, username, role, reportingManagerId }, select: { id: true } });
  users[key] = u;
  tokens[key] = signToken({ sub: u.id, role, username } as never);
}
const api = async (who: string | null, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json: any = null;
  try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json };
};
const raise = async (who: string, over: Record<string, unknown> = {}) => (await api(who, "POST", "/tickets", { ...good, ...over })).json.data as { id: string; status: string };

before(async () => {
  const rows = await prisma.$queryRaw<{ current_database: string }[]>`select current_database()::text as current_database`;
  if (rows[0]?.current_database !== "crm_iso") throw new Error(`GUARD: only runs on crm_iso (got ${rows[0]?.current_database})`);
  await makeUser("admin", Role.ADMIN);
  await makeUser("mgrA", Role.MANAGER);
  await makeUser("mgrB", Role.MANAGER);
  await makeUser("salesA", Role.SALESPERSON, users.mgrA!.id);
  await makeUser("salesB", Role.SALESPERSON, users.mgrB!.id);
  await makeUser("hr", Role.HR);
  await makeUser("recruiter", Role.RECRUITER);
  const app = express();
  app.use(requestId);
  app.use(express.json());
  app.use("/tickets", ticketsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  const ids = Object.values(users).map((u) => u.id);
  await prisma.ticketComment.deleteMany({ where: { OR: [{ authorId: { in: ids } }, { ticket: { raisedById: { in: ids } } }] } });
  await prisma.ticket.deleteMany({ where: { raisedById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids }, role: Role.SALESPERSON } }); // reports first, then the managers they point at
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.$disconnect();
});

describe("tickets: role gate", () => {
  it("only a Salesperson raises a ticket", async () => {
    assert.equal((await api(null, "POST", "/tickets", good)).status, 401);
    for (const who of ["admin", "mgrA", "hr", "recruiter"]) assert.equal((await api(who, "POST", "/tickets", good)).status, 403, who);
    assert.ok(ok((await api("salesA", "POST", "/tickets", good)).status));
  });
  it("HR and Recruiter cannot read tickets at all", async () => {
    for (const who of ["hr", "recruiter"]) for (const p of ["/tickets", "/tickets/open-count", `/tickets/${randomUUID()}`]) assert.equal((await api(who, "GET", p)).status, 403, `${who} ${p}`);
  });
});

describe("tickets: create validation", () => {
  it("rejects a bad category, short subject/description, and over-long text (400)", async () => {
    for (const over of [{ category: "NOPE" }, { subject: "ab" }, { description: "too short" }, { subject: "x".repeat(201) }, { description: "y".repeat(5001) }, { priority: "CRITICAL" }, { subject: "   " }]) {
      assert.equal((await api("salesA", "POST", "/tickets", { ...good, ...over })).status, 400, JSON.stringify(over).slice(0, 60));
    }
  });
  it("defaults priority to MEDIUM, status OPEN, trims text, and a client cannot set status/raisedBy", async () => {
    const res = await api("salesA", "POST", "/tickets", { category: "OTHER", subject: "  Need help  ", description: "  Something is wrong here.  ", status: "CLOSED", raisedById: users.salesB!.id });
    assert.ok(ok(res.status), `status ${res.status}`);
    const t = res.json.data;
    assert.equal(t.priority, "MEDIUM");
    assert.equal(t.status, "OPEN");
    assert.equal(t.subject, "Need help");
    assert.equal(t.raisedBy.id, users.salesA!.id);
  });
});

describe("tickets: read scope", () => {
  let a1: string, b1: string;
  before(async () => { a1 = (await raise("salesA")).id; b1 = (await raise("salesB")).id; });

  it("salesperson sees only their own; another's id looks missing (404)", async () => {
    const list = (await api("salesA", "GET", "/tickets?pageSize=100")).json.data.items.map((t: { id: string }) => t.id);
    assert.ok(list.includes(a1) && !list.includes(b1));
    assert.equal((await api("salesA", "GET", `/tickets/${b1}`)).status, 404);
    assert.equal((await api("salesA", "GET", `/tickets/${a1}`)).status, 200);
  });
  it("manager sees only direct reports' tickets", async () => {
    const list = (await api("mgrA", "GET", "/tickets?pageSize=100")).json.data.items.map((t: { id: string }) => t.id);
    assert.ok(list.includes(a1) && !list.includes(b1));
    assert.equal((await api("mgrA", "GET", `/tickets/${b1}`)).status, 404);
    assert.equal((await api("mgrA", "POST", `/tickets/${b1}/comments`, { body: "hi" })).status, 404);
    assert.equal((await api("mgrA", "PATCH", `/tickets/${b1}/status`, { status: "RESOLVED" })).status, 404);
  });
  it("admin sees everyone's", async () => {
    const list = (await api("admin", "GET", "/tickets?pageSize=100")).json.data.items.map((t: { id: string }) => t.id);
    assert.ok(list.includes(a1) && list.includes(b1));
  });
  it("pagination and status filter: pages do not overlap, pageSize caps at 100, bad values 400", async () => {
    for (let i = 0; i < 3; i++) await raise("salesB", { subject: `Page test ${i}` });
    const p1 = (await api("salesB", "GET", "/tickets?page=1&pageSize=2")).json.data;
    assert.equal(p1.items.length, 2);
    assert.ok(p1.total >= 4);
    const p2 = (await api("salesB", "GET", "/tickets?page=2&pageSize=2")).json.data;
    assert.ok(p2.items.length >= 1 && !p2.items.some((t: { id: string }) => p1.items.some((x: { id: string }) => x.id === t.id)), "pages must not overlap");
    assert.equal((await api("salesB", "GET", "/tickets?pageSize=101")).status, 400);
    assert.equal((await api("salesB", "GET", "/tickets?page=0")).status, 400);
    assert.equal((await api("salesB", "GET", "/tickets?status=BOGUS")).status, 400);
    assert.equal((await api("salesB", "GET", "/tickets?status=CLOSED")).json.data.items.length, 0);
  });
  it("bad ticket id -> 400", async () => assert.equal((await api("admin", "GET", "/tickets/nope")).status, 400));
});

describe("tickets: comments", () => {
  it("adds a comment (author recorded, count and thread updated); empty/over-long -> 400", async () => {
    const t = await raise("salesA");
    assert.equal((await api("salesA", "POST", `/tickets/${t.id}/comments`, { body: "   " })).status, 400);
    assert.equal((await api("salesA", "POST", `/tickets/${t.id}/comments`, { body: "x".repeat(2001) })).status, 400);
    const c = await api("mgrA", "POST", `/tickets/${t.id}/comments`, { body: "Looking into it" });
    assert.ok(ok(c.status));
    assert.equal(c.json.data.author.id, users.mgrA!.id);
    const full = (await api("salesA", "GET", `/tickets/${t.id}`)).json.data;
    assert.equal(full.commentCount, 1);
    assert.equal(full.comments[0].body, "Looking into it");
  });
  it("a CLOSED ticket refuses comments (409) until reopened", async () => {
    const t = await raise("salesA");
    assert.equal((await api("salesA", "PATCH", `/tickets/${t.id}/status`, { status: "CLOSED" })).status, 200);
    assert.equal((await api("salesA", "POST", `/tickets/${t.id}/comments`, { body: "still broken" })).status, 409);
    assert.equal((await api("admin", "POST", `/tickets/${t.id}/comments`, { body: "admin too" })).status, 409);
    assert.equal((await api("salesA", "PATCH", `/tickets/${t.id}/status`, { status: "OPEN" })).status, 200);
    assert.ok(ok((await api("salesA", "POST", `/tickets/${t.id}/comments`, { body: "now it works" })).status));
  });
});

describe("tickets: status rules", () => {
  it("salesperson may only close their own, or reopen a resolved/closed one; nothing else", async () => {
    const t = await raise("salesA");
    for (const s of ["IN_PROGRESS", "RESOLVED"]) assert.equal((await api("salesA", "PATCH", `/tickets/${t.id}/status`, { status: s })).status, 403, s);
    assert.equal((await api("salesA", "PATCH", `/tickets/${t.id}/status`, { status: "OPEN" })).status, 403, "reopening an already-open ticket is not allowed for the raiser");
    assert.equal((await api("mgrA", "PATCH", `/tickets/${t.id}/status`, { status: "RESOLVED" })).status, 200);
    assert.equal((await api("salesA", "PATCH", `/tickets/${t.id}/status`, { status: "OPEN" })).status, 200, "reopen after resolved");
    assert.equal((await api("salesA", "PATCH", `/tickets/${t.id}/status`, { status: "BOGUS" })).status, 400);
  });
  it("resolving stamps resolvedBy/At once (first resolver wins); reopening clears them", async () => {
    const t = await raise("salesA");
    const r1 = (await api("mgrA", "PATCH", `/tickets/${t.id}/status`, { status: "RESOLVED" })).json.data;
    assert.equal(r1.resolvedBy.id, users.mgrA!.id);
    assert.ok(r1.resolvedAt);
    const r2 = (await api("admin", "PATCH", `/tickets/${t.id}/status`, { status: "CLOSED" })).json.data;
    assert.equal(r2.resolvedBy.id, users.mgrA!.id, "closing after resolving keeps the original resolver");
    assert.equal(r2.resolvedAt, r1.resolvedAt);
    const r3 = (await api("salesA", "PATCH", `/tickets/${t.id}/status`, { status: "OPEN" })).json.data;
    assert.equal(r3.resolvedBy, null);
    assert.equal(r3.resolvedAt, null);
  });
  it("setting the same status is a harmless no-op", async () => {
    const t = await raise("salesA");
    assert.equal((await api("mgrA", "PATCH", `/tickets/${t.id}/status`, { status: "OPEN" })).status, 200);
  });
});

describe("tickets: open-count", () => {
  it("counts only OPEN and IN_PROGRESS within the caller's scope", async () => {
    const before0 = (await api("salesB", "GET", "/tickets/open-count")).json.data.count as number;
    const t = await raise("salesB");
    assert.equal((await api("salesB", "GET", "/tickets/open-count")).json.data.count, before0 + 1);
    await api("mgrB", "PATCH", `/tickets/${t.id}/status`, { status: "IN_PROGRESS" });
    assert.equal((await api("salesB", "GET", "/tickets/open-count")).json.data.count, before0 + 1);
    await api("mgrB", "PATCH", `/tickets/${t.id}/status`, { status: "RESOLVED" });
    assert.equal((await api("salesB", "GET", "/tickets/open-count")).json.data.count, before0);
  });
});
