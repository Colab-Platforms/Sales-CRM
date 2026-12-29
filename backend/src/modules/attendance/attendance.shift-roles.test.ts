// Who has a shift of their own: salespersons, managers and admins clock in / break / clock out; HR and recruiters do not. The real router with a stand-in service, so no database is involved.
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { Role, WorkStatus } from "../../../generated/prisma/enums.js";

process.env.JWT_SECRET ||= "throwaway-test-secret";
process.env.DATABASE_URL ||= "postgresql://stub:stub@127.0.0.1:1/stub";
const { prisma } = await import("@/lib/prisma.js");
const { signToken } = await import("@/lib/jwt.js");
const { setUserStatusLookup } = await import("@/middlewares/auth.js");
const { errorHandler } = await import("@/middlewares/errorHandler.js");
const { default: AttendanceService, attendanceService } = await import("./attendance.service.js");
const { presence } = await import("./attendance.presence.js");
const { default: router } = await import("./attendance.routes.js");

const USER = "00000000-0000-4000-8000-0000000000aa";

describe("shift endpoints by role", () => {
  const service = attendanceService as any;
  const line = presence as any;
  const calls: string[] = [];
  let server: Server;
  let base: string;

  before(() => {
    setUserStatusLookup(async () => "ACTIVE");
    // Own properties shadow the prototype methods; deleting them in after() brings the real ones back.
    for (const name of ["startSession", "setManualStatus", "heartbeat", "endSession", "getMine", "markConnected"]) {
      service[name] = async (userId: string) => {
        calls.push(`${name}:${userId}`);
        return { session: null };
      };
    }
    line.openUserStream = () => {};
    line.closeUserStream = () => {};
    const app = express();
    app.use(express.json());
    app.use("/attendance", router);
    app.use(errorHandler);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/attendance`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
    setUserStatusLookup(null);
    for (const name of ["startSession", "setManualStatus", "heartbeat", "endSession", "getMine", "markConnected"]) delete service[name];
    delete line.openUserStream;
    delete line.closeUserStream;
  });
  beforeEach(() => {
    calls.length = 0;
  });

  async function status(role: Role, method: string, path: string, body?: unknown): Promise<number> {
    const abort = new AbortController();
    const res = await fetch(`${base}${path}`, {
      method,
      signal: abort.signal,
      headers: { Authorization: `Bearer ${signToken({ sub: USER, role, username: "u" })}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    abort.abort(); // the stream never ends on its own
    return res.status;
  }

  const SHIFT: [string, string, unknown?][] = [
    ["POST", "/start"],
    ["POST", "/status", { status: WorkStatus.TEA_BREAK }],
    ["POST", "/heartbeat"],
    ["POST", "/end"],
    ["GET", "/me"],
    ["GET", "/stream"],
  ];

  for (const role of [Role.SALESPERSON, Role.MANAGER, Role.ADMIN]) {
    it(`${role} can use every shift endpoint, always for their own account`, async () => {
      for (const [method, path, body] of SHIFT) assert.equal(await status(role, method, path, body), 200, `${method} ${path}`);
      assert.ok(calls.length >= SHIFT.length);
      assert.ok(calls.every((c) => c.endsWith(`:${USER}`)), calls.join(", "));
    });
  }

  for (const role of [Role.HR, Role.RECRUITER]) {
    it(`${role} has no shift`, async () => {
      for (const [method, path, body] of SHIFT) assert.equal(await status(role, method, path, body), 403, `${method} ${path}`);
      assert.deepEqual(calls, []);
    });
  }
});

describe("who is told about a status change", () => {
  const realFindUnique = prisma.user.findUnique;
  const line = presence as any;
  let sent: string[];
  let broadcast: string[];

  beforeEach(() => {
    sent = [];
    broadcast = [];
    line.sendToUser = (userId: string) => sent.push(userId);
    line.broadcastToTeam = (event: { userId: string }) => broadcast.push(event.userId);
  });
  afterEach(() => {
    (prisma.user as any).findUnique = realFindUnique;
    delete line.sendToUser;
    delete line.broadcastToTeam;
  });

  const publish = async (role: Role) => {
    (prisma.user as any).findUnique = async () => ({ name: "Someone", role, reportingManagerId: null });
    await (new AttendanceService() as any).publish(USER, WorkStatus.ACTIVE, new Date(), false);
  };

  it("a salesperson's change goes to them and to the team board", async () => {
    await publish(Role.SALESPERSON);
    assert.deepEqual([sent, broadcast], [[USER], [USER]]);
  });

  for (const role of [Role.MANAGER, Role.ADMIN]) {
    it(`a ${role} change goes only to them: the team board lists salespersons`, async () => {
      await publish(role);
      assert.deepEqual([sent, broadcast], [[USER], []]);
    });
  }
});
