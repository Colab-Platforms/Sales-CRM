// Demo attendance: a Telecaller's clock-in / break workflow, the live team board (Admin, Manager), the daily report and the calendar records - all computed from the
// session's own fictional shifts. Past days are generated deterministically from the user and date, so the calendar looks the same on every visit.
import type { Request, Router } from "express";
import { DAY, HOUR, demoId, istDay, type DemoUser, type DemoWorld } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import * as views from "./demo.views.js";

const MIN = 60_000;
export type ShiftStatus = "ACTIVE" | "ON_CALL" | "TEA_BREAK" | "LUNCH_BREAK" | "BIO_BREAK" | "TEAM_HUDDLE" | "IDLE" | "OFFLINE";
export interface DemoShift { id: string; startedAt: number; endedAt: number | null; status: ShiftStatus; statusSince: number; acc: Record<string, number> }

const MANUAL: ShiftStatus[] = ["ACTIVE", "TEA_BREAK", "LUNCH_BREAK", "BIO_BREAK", "TEAM_HUDDLE"];
const SHIFT_MS = 9 * HOUR;
const BREAK_ALLOWANCE_MS = 60 * MIN;
const PRODUCTIVE_TARGET_MS = 5 * HOUR;

const hash = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return ((h >>> 0) % 10000) / 10000; };
const istStart = (date: string) => Date.parse(`${date}T00:00:00+05:30`);
const iso = (ms: number) => new Date(ms).toISOString();
const text = (v: unknown, max = 40): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

function summaryOf(s: DemoShift, now: number) {
  const end = s.endedAt ?? now;
  const acc = { ...s.acc };
  const bucket = s.status === "ACTIVE" ? "active" : s.status === "ON_CALL" ? "calling" : s.status === "TEA_BREAK" ? "tea" : s.status === "LUNCH_BREAK" ? "lunch" : s.status === "BIO_BREAK" ? "bio" : s.status === "TEAM_HUDDLE" ? "huddle" : s.status === "IDLE" ? "idle" : "";
  if (bucket && !s.endedAt) acc[bucket] = (acc[bucket] ?? 0) + Math.max(now - s.statusSince, 0);
  const elapsed = Math.max(end - s.startedAt, 0);
  const tea = acc.tea ?? 0, lunch = acc.lunch ?? 0, bio = acc.bio ?? 0, huddle = acc.huddle ?? 0, calling = acc.calling ?? 0, idle = acc.idle ?? 0;
  const breakTotal = tea + lunch + bio;
  const productive = Math.max(elapsed - breakTotal - huddle - idle, 0);
  return { shiftElapsedMs: elapsed, shiftRemainingMs: Math.max(SHIFT_MS - elapsed, 0), shiftOverrunMs: Math.max(elapsed - SHIFT_MS, 0), teaMs: tea, lunchMs: lunch, bioMs: bio, breakTotalMs: breakTotal, breakRemainingMs: Math.max(BREAK_ALLOWANCE_MS - breakTotal, 0), breakOverageMs: Math.max(breakTotal - BREAK_ALLOWANCE_MS, 0), huddleMs: huddle, callingMs: calling, idleMs: idle, productiveMs: productive, productiveTargetMs: PRODUCTIVE_TARGET_MS, targetMet: productive >= PRODUCTIVE_TARGET_MS };
}
const viewOf = (s: DemoShift, now: number) => ({ id: s.id, startedAt: iso(s.startedAt), endedAt: s.endedAt ? iso(s.endedAt) : null, status: s.endedAt ? "OFFLINE" : s.status, statusSince: iso(s.statusSince), summary: summaryOf(s, now) });

/** Four telecallers are already clocked in when the demo opens during working hours, so the live board is not empty. */
function seed(world: DemoWorld, now: number): void {
  if (world.extra.shiftsSeeded) return;
  world.extra.shiftsSeeded = true;
  const hourIst = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" }).format(now));
  if (hourIst < 10 || hourIst >= 19) return;
  const tele = world.users.filter((u) => u.role === "SALESPERSON").slice(0, 4);
  const states: ShiftStatus[] = ["ACTIVE", "ON_CALL", "TEA_BREAK", "ACTIVE"];
  tele.forEach((u, i) => {
    const startedAt = istStart(istDay(now)) + (9 * HOUR + 25 * MIN + i * 7 * MIN);
    if (startedAt >= now) return;
    world.extra.shifts[u.id] = { id: demoId(32, i + 1), startedAt, endedAt: null, status: states[i]!, statusSince: Math.max(startedAt, now - (6 + i * 4) * MIN), acc: { tea: 12 * MIN + i * 5 * MIN, calling: 50 * MIN, idle: 6 * MIN } };
  });
}

export function dayRecord(world: DemoWorld, u: DemoUser, date: string, today: string, now: number) {
  const empty = { checkIn: null, checkOut: null, stillWorking: false, workingMs: 0, productiveMs: 0, breakMs: 0, sessions: 0, calls: 0, talkTimeSec: 0, remarks: [] as string[] };
  if (date > today) return null;
  const start = istStart(date);
  const calls = world.calls.filter((c) => c.agentId === u.id && c.at >= start && c.at < start + DAY);
  const talk = calls.reduce((s, c) => s + c.durationSeconds, 0);
  if (date === today) {
    const shift = world.extra.shifts[u.id];
    if (shift) { const sm = summaryOf(shift, now); return { date, status: "PRESENT" as const, checkIn: iso(shift.startedAt), checkOut: shift.endedAt ? iso(shift.endedAt) : null, stillWorking: !shift.endedAt, workingMs: sm.shiftElapsedMs, productiveMs: sm.productiveMs, breakMs: sm.breakTotalMs, sessions: 1, calls: calls.length, talkTimeSec: talk, remarks: sm.breakOverageMs > 0 ? ["Break limit exceeded"] : [] }; }
    const hourIst = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" }).format(now));
    return { date, status: hourIst < 11 ? ("PENDING" as const) : ("ABSENT" as const), ...empty };
  }
  const h = hash(`${u.id}${date}`);
  if (h < 0.09) return { date, status: "ABSENT" as const, ...empty };
  const checkIn = start + 9 * HOUR + 10 * MIN + Math.floor(hash(`in${u.id}${date}`) * 55) * MIN;
  const working = 8 * HOUR + Math.floor(hash(`out${u.id}${date}`) * 90) * MIN;
  const breakMs = (40 + Math.floor(hash(`br${u.id}${date}`) * 40)) * MIN;
  return { date, status: "PRESENT" as const, checkIn: iso(checkIn), checkOut: iso(checkIn + working), stillWorking: false, workingMs: working, productiveMs: Math.round((working - breakMs) * (0.62 + hash(`pr${u.id}${date}`) * 0.2)), breakMs, sessions: 1, calls: calls.length, talkTimeSec: talk, remarks: breakMs > BREAK_ALLOWANCE_MS ? ["Break limit exceeded"] : [] };
}

export function registerAttendance(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const sales = roles("SALESPERSON");
  const staff = roles("ADMIN", "MANAGER");
  const all3 = roles("ADMIN", "MANAGER", "SALESPERSON");
  const me = (req: Request) => v(req).user;
  const people = (req: Request): DemoUser[] => views.teamFor(w(req), v(req));
  const now = () => Date.now();

  router.get("/attendance/me", sales, (req, res) => { seed(w(req), now()); const s = w(req).extra.shifts[me(req).id]; ok(res, { session: s && !s.endedAt ? viewOf(s, now()) : s ? viewOf(s, now()) : null, serverTime: iso(now()) }); });
  router.post("/attendance/start", sales, (req, res) => {
    const world = w(req); seed(world, now());
    const cur = world.extra.shifts[me(req).id];
    if (cur && !cur.endedAt) return void ok(res, { session: viewOf(cur, now()), serverTime: iso(now()) });
    const s: DemoShift = { id: demoId(32, ++world.extra.counter), startedAt: now(), endedAt: null, status: "ACTIVE", statusSince: now(), acc: {} };
    world.extra.shifts[me(req).id] = s;
    ok(res, { session: viewOf(s, now()), serverTime: iso(now()) }, "Shift started (demo)", 201);
  });
  router.post("/attendance/end", sales, (req, res) => {
    const s = w(req).extra.shifts[me(req).id];
    if (!s || s.endedAt) return void fail(res, 409, "No shift is running.");
    const sm = summaryOf(s, now());
    s.endedAt = now(); s.acc = { tea: sm.teaMs, lunch: sm.lunchMs, bio: sm.bioMs, huddle: sm.huddleMs, calling: sm.callingMs, idle: sm.idleMs, active: sm.productiveMs };
    ok(res, null, "Shift ended (demo)");
  });
  router.post("/attendance/heartbeat", sales, (_req, res) => ok(res, null));
  router.post("/attendance/status", sales, (req, res) => {
    const world = w(req);
    const s = world.extra.shifts[me(req).id];
    const status = text((req.body ?? {}).status) as ShiftStatus;
    if (!s || s.endedAt) return void fail(res, 409, "Start your shift first.");
    if (!MANUAL.includes(status)) return void fail(res, 400, "Choose Active, Tea break, Lunch break, Bio break or Team huddle.");
    const onBreak = (st: ShiftStatus) => st === "TEA_BREAK" || st === "LUNCH_BREAK" || st === "BIO_BREAK";
    if (onBreak(status) && !onBreak(s.status)) {
      const manager = me(req).managerId;
      const limit = manager ? world.extra.breakLimits[manager] ?? null : null;
      const peers = world.users.filter((u) => u.managerId === manager && u.id !== me(req).id && world.extra.shifts[u.id] && !world.extra.shifts[u.id]!.endedAt && onBreak(world.extra.shifts[u.id]!.status)).length;
      if (limit !== null && peers >= limit) return void fail(res, 409, `Break limit reached: ${peers} of your team are already on a break. Try again in a few minutes.`);
    }
    const sm = summaryOf(s, now());
    s.acc = { active: sm.productiveMs, tea: sm.teaMs, lunch: sm.lunchMs, bio: sm.bioMs, huddle: sm.huddleMs, calling: sm.callingMs, idle: sm.idleMs };
    s.status = status; s.statusSince = now();
    ok(res, { session: viewOf(s, now()), serverTime: iso(now()) });
  });

  router.get("/attendance/team", staff, (req, res) => {
    seed(w(req), now());
    ok(res, { serverTime: iso(now()), members: people(req).map((u) => { const s = w(req).extra.shifts[u.id]; const live = s && !s.endedAt ? s : null; return { userId: u.id, name: u.name, username: u.username, managerId: u.managerId, status: live ? live.status : "OFFLINE", statusSince: live ? iso(live.statusSince) : null, shiftStartedAt: live ? iso(live.startedAt) : null, summary: live ? summaryOf(live, now()) : null }; }) });
  });
  router.get("/attendance/break-limit", staff, (req, res) => ok(res, { managerId: me(req).id, maxConcurrentBreaks: w(req).extra.breakLimits[me(req).id] ?? null }));
  router.put("/attendance/break-limit", staff, (req, res) => {
    const raw = (req.body ?? {}).maxConcurrentBreaks;
    if (raw !== null && !(Number.isInteger(raw) && raw >= 0 && raw <= 50)) return void fail(res, 400, "Enter a whole number between 0 and 50, or leave it empty for no limit.");
    w(req).extra.breakLimits[me(req).id] = raw;
    ok(res, { managerId: me(req).id, maxConcurrentBreaks: raw }, "Saved (demo)");
  });

  router.get("/attendance/report", all3, (req, res) => {
    const world = w(req); seed(world, now());
    const today = istDay(now());
    const date = /^\d{4}-\d{2}-\d{2}$/.test(text(req.query.date)) ? text(req.query.date) : today;
    if (date > today) return void fail(res, 400, "Pick a date that is not in the future.");
    let rows = people(req);
    if (text(req.query.userId)) rows = rows.filter((u) => u.id === req.query.userId);
    ok(res, { date, rows: rows.map((u) => {
      const rec = dayRecord(world, u, date, today, now());
      const shift = date === today ? world.extra.shifts[u.id] : undefined;
      const sessions = shift ? [viewOf(shift, now())] : rec && rec.status === "PRESENT" ? [{ id: demoId(32, Math.floor(hash(u.id + date) * 9000)), startedAt: rec.checkIn!, endedAt: rec.checkOut, status: "OFFLINE", statusSince: rec.checkOut ?? rec.checkIn!, summary: { ...summaryOf({ id: "x", startedAt: Date.parse(rec.checkIn!), endedAt: Date.parse(rec.checkOut!), status: "OFFLINE", statusSince: 0, acc: { tea: rec.breakMs * 0.4, lunch: rec.breakMs * 0.5, bio: rec.breakMs * 0.1, calling: rec.talkTimeSec * 1000 } }, now()), productiveMs: rec.productiveMs } }] : [];
      return { userId: u.id, name: u.name, username: u.username, firstLoginAt: rec?.checkIn ?? null, lastLogoutAt: rec?.checkOut ?? null, sessions, summary: sessions[0]?.summary ?? null };
    }) });
  });

  router.get("/attendance/records", all3, (req, res) => {
    const world = w(req); seed(world, now());
    const q = req.query as Record<string, string>;
    const today = istDay(now());
    const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from ?? "") ? q.from! : today;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to ?? "") ? q.to! : today;
    if (from > to) return void fail(res, 400, "The From date must be on or before the To date.");
    if ((Date.parse(to) - Date.parse(from)) / DAY > 92) return void fail(res, 400, "Choose a range of at most 93 days.");
    const status = q.status === "PRESENT" || q.status === "ABSENT" ? q.status : "ALL";
    const days: string[] = [];
    for (let d = Date.parse(`${from}T00:00:00Z`); d <= Date.parse(`${to}T00:00:00Z`); d += DAY) days.push(new Date(d).toISOString().slice(0, 10));
    let pool = people(req);
    const team = pool.map((u) => ({ id: u.id, name: u.name, employeeId: `EMP-${u.id.slice(-3)}` }));
    if (q.userId) pool = pool.filter((u) => u.id === q.userId);
    const joinedOn = "2026-01-05";
    const totalsOf = (recs: NonNullable<ReturnType<typeof dayRecord>>[]) => { const present = recs.filter((r) => r.status === "PRESENT").length; const absent = recs.filter((r) => r.status === "ABSENT").length; return { present, absent, expected: present + absent, attended: present, workingMs: recs.reduce((s, r) => s + r.workingMs, 0), productiveMs: recs.reduce((s, r) => s + r.productiveMs, 0), calls: recs.reduce((s, r) => s + r.calls, 0), talkTimeSec: recs.reduce((s, r) => s + r.talkTimeSec, 0), attendancePct: present + absent ? Math.round((present / (present + absent)) * 1000) / 10 : null }; };
    const employees = pool.map((u) => {
      const recs = days.map((d) => dayRecord(world, u, d, today, now())).filter((r): r is NonNullable<typeof r> => r !== null);
      return { id: u.id, name: u.name, employeeId: `EMP-${u.id.slice(-3)}`, joinedOn, totals: totalsOf(recs), records: status === "ALL" ? recs : recs.filter((r) => r.status === status) };
    });
    const everyone = employees.flatMap((e) => e.records);
    const daily = days.filter((d) => d <= today).map((d) => { const recs = employees.map((e) => e.records.find((r) => r.date === d)).filter((r): r is NonNullable<typeof r> => Boolean(r)); const present = recs.filter((r) => r.status === "PRESENT").length; const absent = recs.filter((r) => r.status === "ABSENT").length; return { date: d, present, absent, expected: present + absent, attendancePct: present + absent ? Math.round((present / (present + absent)) * 1000) / 10 : null }; });
    const page = Math.max(Number(q.page) || 1, 1), pageSize = Math.min(Math.max(Number(q.pageSize) || 50, 1), 1000);
    ok(res, { range: { from, to, days, today, tzOffsetMinutes: 330 }, filters: { userId: q.userId ?? null, status }, policy: { trackingStartedOn: joinedOn, cutoff: "11:00", weeklyOff: null, halfDay: false, leaveAndHolidays: false }, summary: { ...totalsOf(everyone), totalEmployees: employees.length }, daily, employees: employees.slice((page - 1) * pageSize, page * pageSize), pagination: { page, pageSize, pages: Math.max(1, Math.ceil(employees.length / pageSize)), total: employees.length }, team });
  });
}
