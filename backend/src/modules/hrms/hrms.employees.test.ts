// HRMS employees report: attendance is reported for salespersons only. Managers and admins clock in too, but who may see theirs is not decided yet. The database is a stand-in object.
import { it } from "node:test";
import assert from "node:assert/strict";
import { Role } from "../../../generated/prisma/enums.js";
import type { DbClient } from "@/lib/leadScope.js";

process.env.DATABASE_URL ||= "postgresql://stub:stub@127.0.0.1:1/stub";
const { HrmsReportingService } = await import("./hrms.service.js");
const { resolveHrmsRange } = await import("./hrms.range.js");

const NOW = new Date("2026-03-20T08:00:00Z");
const RANGE = resolveHrmsRange({ range: "custom", from: "2026-03-10", to: "2026-03-11" }, NOW);
const joined = new Date("2026-01-01T00:00:00Z");
const users = [Role.SALESPERSON, Role.MANAGER, Role.ADMIN].map((role) => ({ id: role, name: role, role, status: "ACTIVE", createdAt: joined, reportingManagerId: null }));
const start = new Date("2026-03-10T04:00:00Z");
const end = new Date("2026-03-10T12:00:00Z");
const sessions = users.map((u) => ({ id: `s-${u.id}`, userId: u.id, startedAt: start, endedAt: end, endReason: "LOGOUT", lastSeenAt: end, statusLogs: [{ status: "ACTIVE", startedAt: start, endedAt: end }] }));

const db = {
  user: { findMany: async () => users },
  workSession: {
    // One page of rows, then nothing, whichever way the caller pages.
    findMany: async (a: { skip?: number; cursor?: unknown }) => (a.skip || a.cursor ? [] : sessions),
    groupBy: async () => users.map((u) => ({ userId: u.id, _count: { _all: 1 } })),
    aggregate: async () => ({ _min: { startedAt: start } }),
  },
  incentiveMonth: { findMany: async () => [] },
} as unknown as DbClient;

it("reports attendance for a salesperson and none for a manager or admin who clocked in", async () => {
  const svc = new HrmsReportingService({ db, now: () => NOW, telecallerWindow: async () => [] } as never);
  const report = await svc.employees(RANGE);
  assert.equal(report.availability.employees!.available, true);
  const rows = report.data.employees as { employeeId: string; attendance: { present: number; absent: number } | null }[];
  const of = (id: string) => rows.find((r) => r.employeeId === id)!.attendance;
  assert.deepEqual([of(Role.SALESPERSON)!.present, of(Role.SALESPERSON)!.absent], [1, 1]);
  assert.equal(of(Role.MANAGER), null);
  assert.equal(of(Role.ADMIN), null);
});
