import { prisma } from "@/lib/prisma.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { cachedDuplicateCheckoutIds } from "../orders/abandoned.dashboard.canonical.js";
import { ApiError } from "@/utils/apiError.js";
import STATUS_CODES from "@/utils/statusCodes.js";
import {
  ActivityType,
  LeadWorkingStatus,
  LifecycleStage,
  Role,
  UserStatus,
  WorkStatus,
} from "../../../generated/prisma/enums.js";
import { PRODUCTIVE_TARGET_MS, REPORT_TZ_OFFSET_MINUTES } from "../attendance/attendance.constants.js";
import { computeSummary, mergeSummaries } from "../attendance/attendance.calc.js";
import { classify, leadStages, matchesCallStatus, matchesLeadStatus, ownerProgress, type CallStatusFilter, type LeadStageInput, type LeadStatusFilter } from "./manager.metrics.js";
import { emptySales, addSale, mergeSales, ordersCsv, salesOut, soldOrders, type SalesCents, type SalesFilters } from "./manager.sales.js";

// ---------------------------------------------------------------------------------------------
// Definitions (kept in one place so the dashboard and the per-salesperson report always agree):
//
//  Calls          Call rows (never derived from lead status changes), grouped by the call's start
//                 timestamp (createdAt when it never started) in the manager's timezone.
//  Connected      status CONNECTED / COMPLETED / AGENT_ANSWERED  (the customer was reached)
//  Failed         status FAILED
//  Not connected  everything else (NO_ANSWER, BUSY, NOT_REACHABLE, still ringing, ...)
//  Talk time      sum of durationSeconds of connected calls
//  Unique leads   distinct leadIds called in the period - deliberately NOT the same as calls made
//  Lead metrics   a cohort: leads that came in (createdAt) during the selected range and are currently owned
//                 by a team salesperson - one row per lead, so a reassigned lead counts once, under its current
//                 owner. Total leads = that cohort + the leads received in the range that no salesperson has yet,
//                 so Total = Assigned + Unassigned always holds. Contacted = has a call (or has moved past NEW/ASSIGNED),
//                 Interested = INTERESTED/CONVERTED or has an interested period, Converted = CONVERTED.
//  Productivity   WorkSession/StatusLog via the attendance module's computeSummary (productiveMs).
//  Sales          orders in a sold state (CONFIRMED through DELIVERED; never draft, pending payment,
//                 cancelled, returned or refunded) closed by a team member: Order.confirmedByUserId,
//                 dated by confirmedAt. Revenue = totalAmount minus refunds (computePaymentBreakdown);
//                 an order refunded in full drops out. Call/lead filters do not apply.
//                 COD / Prepaid use the orders module's derivePaymentMode; an order with no payment
//                 recorded yet counts in the totals but in neither split.
//  Products       the same sold orders' line items, variants rolled up to the product. Product revenue
//                 is the line totals, so it excludes shipping and order-level discounts.
// ---------------------------------------------------------------------------------------------

export const TEAM_CONVERSION_TARGET_PERCENT = 6;
const MAX_RANGE_DAYS = 92;
const DAY_MS = 24 * 60 * 60_000;

export type { CallStatusFilter, LeadStatusFilter } from "./manager.metrics.js";

export interface AnalyticsViewer {
  id: string;
  role: Role;
}

export interface AnalyticsFilters extends SalesFilters {
  from: string; // YYYY-MM-DD, inclusive, in the manager's timezone
  to: string; // YYYY-MM-DD, inclusive
  salespersonId?: string;
  /** Lead source (Source.id); narrows the lead metrics only, not calls or sales. */
  sourceId?: string;
  callStatus: CallStatusFilter;
  leadStatus: LeadStatusFilter;
  tzOffsetMinutes: number;
}

interface CallCounts {
  calls: number;
  connected: number;
  notConnected: number;
  failed: number;
  uniqueLeads: number;
  talkTimeSec: number;
}

const emptyCounts = (): CallCounts => ({ calls: 0, connected: 0, notConnected: 0, failed: 0, uniqueLeads: 0, talkTimeSec: 0 });

function dayKey(date: Date, tz: number): string {
  return new Date(date.getTime() + tz * 60_000).toISOString().slice(0, 10);
}

function rangeBounds(f: AnalyticsFilters) {
  const start = new Date(Date.parse(`${f.from}T00:00:00.000Z`) - f.tzOffsetMinutes * 60_000);
  const end = new Date(Date.parse(`${f.to}T00:00:00.000Z`) - f.tzOffsetMinutes * 60_000 + DAY_MS);
  return { start, end };
}

function listDays(f: AnalyticsFilters): string[] {
  const days: string[] = [];
  for (let t = Date.parse(`${f.from}T00:00:00.000Z`); t <= Date.parse(`${f.to}T00:00:00.000Z`); t += DAY_MS) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
}

/** Narrows a Lead condition to one campaign segment; nothing when All Segments is selected. */
const inSegment = (segmentId?: string) => (segmentId ? { segments: { some: { segmentId } } } : {});

interface LeadRow extends LeadStageInput {
  id: string;
  ownerId: string | null;
  assignedAt: Date;
}

class ManagerAnalyticsService {
  // Who a viewer may report on: a manager sees only their direct reports, an admin sees every active salesperson.
  // The route admits only these two roles; anything else is refused here too, so the scope never widens by accident.
  private async getTeam(viewer: AnalyticsViewer) {
    if (viewer.role !== Role.MANAGER && viewer.role !== Role.ADMIN) throw new ApiError("Forbidden", STATUS_CODES.FORBIDDEN);
    return prisma.user.findMany({
      where: {
        role: Role.SALESPERSON,
        status: UserStatus.ACTIVE,
        ...(viewer.role === Role.MANAGER ? { reportingManagerId: viewer.id } : {}),
      },
      select: { id: true, name: true, username: true, phone: true, email: true, status: true },
      orderBy: { name: "asc" },
    });
  }

  private async leadCohort(ownerIds: string[], start: Date, end: Date, sourceId?: string, segmentId?: string): Promise<LeadRow[]> {
    if (ownerIds.length === 0) return [];
    const leads = await prisma.lead.findMany({
      where: {
        ownerId: { in: ownerIds },
        workingStatus: { not: LeadWorkingStatus.DEACTIVATED },
        createdAt: { gte: start, lt: end },
        ...(sourceId ? { sourceId } : {}),
        ...inSegment(segmentId),
      },
      select: {
        id: true,
        ownerId: true,
        workingStatus: true,
        createdAt: true,
        lastContactedAt: true,
        assignments: { where: { isCurrent: true }, select: { assignedAt: true }, take: 1 },
        // Only the team's own records: a lead's stage is judged by what its current owner did after being given it.
        calls: { where: { agentId: { in: ownerIds } }, select: { agentId: true, startedAt: true, createdAt: true } },
        activities: { where: { actorId: { in: ownerIds } }, select: { actorId: true, type: true, title: true, createdAt: true } },
        interestedPeriods: { where: { qualifiedById: { in: ownerIds } }, select: { qualifiedById: true, startedAt: true } },
        orders: { where: { confirmedByUserId: { in: ownerIds } }, select: { confirmedByUserId: true, confirmedAt: true } },
      },
    });
    return leads.map((l) => {
      const assignedAt = l.assignments[0]?.assignedAt ?? l.createdAt;
      return {
        id: l.id,
        ownerId: l.ownerId,
        assignedAt,
        ...ownerProgress({
          ownerId: l.ownerId ?? "",
          since: assignedAt,
          lastContactedAt: l.lastContactedAt,
          calls: l.calls,
          activities: l.activities,
          interestedPeriods: l.interestedPeriods,
          orders: l.orders,
        }),
      };
    });
  }

  /**
   * Leads that came in during [start, end) and that no salesperson has yet: no owner, or held by an admin / manager (e.g.
   * a lead that arrives after hours waits with its manager). A manager counts those given to them; an admin every one.
   * Deactivated leads are left out.
   */
  private unassignedLeads(viewer: AnalyticsViewer, start: Date, end: Date, sourceId?: string, segmentId?: string) {
    return prisma.lead.count({
      where: {
        OR: [{ ownerId: null }, { owner: { role: { not: Role.SALESPERSON } } }],
        // Real leads only: a customer who already bought (synced from Shopify, never worked as a lead) is not waiting for a salesperson.
        lifecycleStage: LifecycleStage.LEAD,
        createdAt: { gte: start, lt: end },
        workingStatus: { not: LeadWorkingStatus.DEACTIVATED },
        ...(sourceId ? { sourceId } : {}),
        ...inSegment(segmentId),
        ...(viewer.role === Role.MANAGER ? { assignedManagerId: viewer.id } : {}),
      },
    });
  }

  private async productivityByDay(userIds: string[], start: Date, end: Date, tz: number) {
    const result = new Map<string, Map<string, number>>(); // userId -> day -> productiveMs
    if (userIds.length === 0) return result;
    const sessions = await prisma.workSession.findMany({
      where: { userId: { in: userIds }, startedAt: { gte: start, lt: end } },
      include: { statusLogs: { orderBy: { startedAt: "asc" } } },
    });
    const now = new Date();
    const summaries = new Map<string, ReturnType<typeof computeSummary>[]>(); // `${userId}|${day}`
    for (const s of sessions) {
      const summary = computeSummary(
        s.statusLogs.map((l) => ({ status: l.status, startedAt: l.startedAt, endedAt: l.endedAt })),
        s.startedAt,
        s.endedAt ?? now,
      );
      const key = `${s.userId}|${dayKey(s.startedAt, tz)}`;
      summaries.set(key, [...(summaries.get(key) ?? []), summary]);
    }
    for (const [key, list] of summaries) {
      const [userId, day] = key.split("|");
      const byDay = result.get(userId) ?? new Map<string, number>();
      byDay.set(day, mergeSummaries(list).productiveMs);
      result.set(userId, byDay);
    }
    return result;
  }

  private async currentStatuses(userIds: string[]) {
    const open = await prisma.workSession.findMany({
      where: { userId: { in: userIds }, endedAt: null },
      select: { userId: true, currentStatus: true },
    });
    return new Map(open.map((s) => [s.userId, s.currentStatus]));
  }

  async overview(viewer: AnalyticsViewer, f: AnalyticsFilters) {
    return this.compute(viewer, f, false);
  }

  async salesperson(viewer: AnalyticsViewer, f: AnalyticsFilters) {
    if (!f.salespersonId) throw new ApiError("salespersonId is required", STATUS_CODES.BAD_REQUEST);
    const data = await this.compute(viewer, f, true);
    const person = data.salespeople[0];
    if (!person) throw new ApiError("Salesperson not found", STATUS_CODES.NOT_FOUND);
    const recentActivity = await this.recentActivity(person.id);
    return { ...data, salesperson: person, recentActivity };
  }

  /**
   * The orders credited to the viewer's telecallers in [from, to] with the Reports' own rules (soldOrders: CRM-confirmed, or assisted within ASSIST_WINDOW_DAYS), narrowed by the same
   * salesperson / payment-mode / order-status filters. Used by the Orders Dashboard's Telecaller Performance section so it cannot drift from Reports. Read-only.
   */
  async creditedOrders(viewer: AnalyticsViewer, f: AnalyticsFilters) {
    const allTeam = await this.getTeam(viewer);
    if (f.salespersonId && !allTeam.some((p) => p.id === f.salespersonId)) throw new ApiError("Salesperson not found", STATUS_CODES.NOT_FOUND);
    const team = f.salespersonId ? allTeam.filter((p) => p.id === f.salespersonId) : allTeam;
    const days = listDays(f);
    if (days.length === 0 || days.length > MAX_RANGE_DAYS) throw new ApiError(`Date range must be between 1 and ${MAX_RANGE_DAYS} days`, STATUS_CODES.BAD_REQUEST);
    const { start, end } = rangeBounds(f);
    return { team: allTeam.map((p) => ({ id: p.id, name: p.name })), orders: await soldOrders(team.map((p) => p.id), start, end, f) };
  }

  /** The checks every report request shares: the date range is within the limit, and a chosen salesperson is one this viewer may report on. Returns that salesperson's name. */
  async assertReportRequest(viewer: AnalyticsViewer, f: AnalyticsFilters): Promise<string | null> {
    const team = await this.getTeam(viewer);
    const person = f.salespersonId ? team.find((p) => p.id === f.salespersonId) : undefined;
    if (f.salespersonId && !person) throw new ApiError("Salesperson not found", STATUS_CODES.NOT_FOUND);
    const days = listDays(f);
    if (days.length === 0 || days.length > MAX_RANGE_DAYS) throw new ApiError(`Date range must be between 1 and ${MAX_RANGE_DAYS} days`, STATUS_CODES.BAD_REQUEST);
    return person?.name ?? null;
  }

  /** Every eligible order behind the Sales & Revenue figures for this viewer and these filters, as CSV. */
  async ordersExport(viewer: AnalyticsViewer, f: AnalyticsFilters) {
    const allTeam = await this.getTeam(viewer);
    if (f.salespersonId && !allTeam.some((p) => p.id === f.salespersonId)) {
      throw new ApiError("Salesperson not found", STATUS_CODES.NOT_FOUND);
    }
    const team = f.salespersonId ? allTeam.filter((p) => p.id === f.salespersonId) : allTeam;
    const days = listDays(f);
    if (days.length === 0 || days.length > MAX_RANGE_DAYS) {
      throw new ApiError(`Date range must be between 1 and ${MAX_RANGE_DAYS} days`, STATUS_CODES.BAD_REQUEST);
    }
    const { start, end } = rangeBounds(f);
    const orders = await soldOrders(team.map((p) => p.id), start, end, f);
    return ordersCsv(orders, new Map(team.map((p) => [p.id, p.name])), f.tzOffsetMinutes);
  }

  private async compute(viewer: AnalyticsViewer, f: AnalyticsFilters, single: boolean) {
    const allTeam = await this.getTeam(viewer);
    if (f.salespersonId && !allTeam.some((p) => p.id === f.salespersonId)) {
      throw new ApiError("Salesperson not found", STATUS_CODES.NOT_FOUND);
    }
    const team = f.salespersonId ? allTeam.filter((p) => p.id === f.salespersonId) : allTeam;
    const ids = team.map((p) => p.id);
    const tz = f.tzOffsetMinutes;
    const { start, end } = rangeBounds(f);
    const days = listDays(f);
    if (days.length === 0 || days.length > MAX_RANGE_DAYS) {
      throw new ApiError(`Date range must be between 1 and ${MAX_RANGE_DAYS} days`, STATUS_CODES.BAD_REQUEST);
    }
    const prevStart = new Date(start.getTime() - (end.getTime() - start.getTime()));
    // Lead totals cover every salesperson who owns a lead from the period, including one since deactivated (their leads
    // were still received and assigned); the per-salesperson rows list only the active team.
    const leadOwnerIds = f.salespersonId
      ? ids
      : (
          await prisma.user.findMany({
            where: { role: Role.SALESPERSON, ...(viewer.role === Role.MANAGER ? { reportingManagerId: viewer.id } : {}) },
            select: { id: true },
          })
        ).map((u) => u.id);

    // Leads received overall only make sense for the whole team; for one salesperson it is their assigned leads.
    const [calls, cohort, prevCohort, productivity, statuses, interestedEvents, convertedEvents, sales, prevSales, unassigned, sources] = await Promise.all([
      prisma.call.findMany({
        where: {
          agentId: { in: ids },
          leadId: { not: null },
          ...(f.segmentId ? { lead: inSegment(f.segmentId) } : {}),
          OR: [
            { startedAt: { gte: start, lt: end } },
            { startedAt: null, createdAt: { gte: start, lt: end } },
          ],
        },
        select: { agentId: true, leadId: true, status: true, startedAt: true, createdAt: true, durationSeconds: true },
      }),
      this.leadCohort(leadOwnerIds, start, end, f.sourceId, f.segmentId),
      this.leadCohort(leadOwnerIds, prevStart, start, f.sourceId, f.segmentId),
      this.productivityByDay(ids, start, end, tz),
      this.currentStatuses(ids),
      prisma.interestedLeadPeriod.findMany({
        where: { qualifiedById: { in: ids }, startedAt: { gte: start, lt: end }, ...(f.segmentId ? { lead: inSegment(f.segmentId) } : {}) },
        select: { qualifiedById: true, startedAt: true },
      }),
      prisma.activity.findMany({
        where: {
          actorId: { in: ids },
          type: ActivityType.STATUS_CHANGE,
          title: "Status changed to CONVERTED",
          createdAt: { gte: start, lt: end },
          ...(f.segmentId ? { lead: inSegment(f.segmentId) } : {}),
        },
        select: { actorId: true, createdAt: true },
      }),
      soldOrders(ids, start, end, f),
      soldOrders(ids, prevStart, start, f),
      // Unassigned leads belong to the team, not to one salesperson.
      f.salespersonId ? [0, 0] : Promise.all([this.unassignedLeads(viewer, start, end, f.sourceId, f.segmentId), this.unassignedLeads(viewer, prevStart, start, f.sourceId, f.segmentId)]),
      prisma.source.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);

    const salesByPerson = new Map<string, SalesCents>();
    const salesByDay = new Map<string, SalesCents>(); // `${userId}|${day}`
    const teamSales = emptySales();
    for (const s of sales) {
      addSale(teamSales, s);
      for (const [map, key] of [[salesByPerson, s.userId], [salesByDay, `${s.userId}|${dayKey(s.at, tz)}`]] as const) {
        const row = map.get(key) ?? emptySales();
        addSale(row, s);
        map.set(key, row);
      }
    }
    const prevTeamSales = emptySales();
    for (const s of prevSales) addSale(prevTeamSales, s);

    // --- products sold: an order counts once per product however many lines/variants it has
    const productAcc = new Map<
      string,
      { name: string; sku: string | null; orders: number; units: number; cents: number; codOrders: number; prepaidOrders: number; byUser: Map<string, number> }
    >();
    for (const s of sales) {
      const seen = new Set<string>();
      for (const i of s.items) {
        const row = productAcc.get(i.key) ?? { name: i.name, sku: i.sku, orders: 0, units: 0, cents: 0, codOrders: 0, prepaidOrders: 0, byUser: new Map() };
        row.units += i.units;
        row.cents += i.cents;
        row.byUser.set(s.userId, (row.byUser.get(s.userId) ?? 0) + i.units);
        if (!seen.has(i.key)) {
          seen.add(i.key);
          row.orders += 1;
          if (s.mode === "COD") row.codOrders += 1;
          else if (s.mode === "PREPAID") row.prepaidOrders += 1;
        }
        productAcc.set(i.key, row);
      }
    }
    const nameOf = new Map(team.map((p) => [p.id, p.name]));
    const products = [...productAcc.entries()]
      .map(([key, r]) => {
        const [topId, topUnits] = [...r.byUser.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
        return {
          key,
          name: r.name,
          sku: r.sku,
          orders: r.orders,
          units: r.units,
          revenue: r.cents / 100,
          codOrders: r.codOrders,
          prepaidOrders: r.prepaidOrders,
          sellers: r.byUser.size,
          topSalesperson: topId ? { id: topId, name: nameOf.get(topId) ?? "", units: topUnits } : null,
        };
      })
      .sort((a, b) => b.revenue - a.revenue || b.units - a.units)
      .slice(0, 50);

    // --- lead cohort metrics (call-status filter does not apply; lead-status filter does)
    const leads = cohort.filter((l) => matchesLeadStatus(l, f.leadStatus));
    const leadStats = new Map<string, { leads: number; contacted: number; interested: number; converted: number }>();
    for (const id of ids) leadStats.set(id, { leads: 0, contacted: 0, interested: 0, converted: 0 });
    for (const lead of leads) {
      const s = leadStages(lead);
      const row = leadStats.get(lead.ownerId ?? "");
      if (!row) continue;
      row.leads += 1;
      if (s.contacted) row.contacted += 1;
      if (s.interested) row.interested += 1;
      if (s.converted) row.converted += 1;
    }

    // --- calls, filtered by the call-status filter, bucketed per salesperson and per day
    const perPerson = new Map<string, CallCounts & { leadSet: Set<string> }>();
    const perDay = new Map<string, Map<string, CallCounts & { leadSet: Set<string> }>>();
    const blank = () => ({ ...emptyCounts(), leadSet: new Set<string>() });
    const matchesCall = (kind: ReturnType<typeof classify>) => matchesCallStatus(kind, f.callStatus);

    for (const c of calls) {
      const kind = classify(c.status);
      if (!matchesCall(kind)) continue;
      const day = dayKey(c.startedAt ?? c.createdAt, tz);
      const person = perPerson.get(c.agentId) ?? blank();
      const dayMap = perDay.get(day) ?? new Map();
      const cell = dayMap.get(c.agentId) ?? blank();
      for (const t of [person, cell]) {
        t.calls += 1;
        t[kind] += 1;
        t.leadSet.add(c.leadId);
        if (kind === "connected") t.talkTimeSec += c.durationSeconds ?? 0;
      }
      perPerson.set(c.agentId, person);
      dayMap.set(c.agentId, cell);
      perDay.set(day, dayMap);
    }

    const interestedByDay = new Map<string, number>();
    for (const e of interestedEvents) {
      const k = `${e.qualifiedById}|${dayKey(e.startedAt, tz)}`;
      interestedByDay.set(k, (interestedByDay.get(k) ?? 0) + 1);
    }
    const convertedByDay = new Map<string, number>();
    for (const e of convertedEvents) {
      const k = `${e.actorId}|${dayKey(e.createdAt, tz)}`;
      convertedByDay.set(k, (convertedByDay.get(k) ?? 0) + 1);
    }

    const finalize = (c: (CallCounts & { leadSet: Set<string> }) | undefined): CallCounts => {
      if (!c) return emptyCounts();
      const { leadSet, ...rest } = c;
      return { ...rest, uniqueLeads: leadSet.size };
    };

    // --- ALL-TIME abandoned-lead counts per salesperson, for the two all-time dashboard cards. Never limited by the report period or any filter.
    // Total = the abandoned leads assigned to the person (exactly what the Abandoned Leads page shows for that telecaller with All days, so the per-person totals add up to its overall count);
    // Pending = of those, the ones still New or Assigned (no first call yet). The same condition drives the list the card opens (abandonment list `pending`), so number and list agree.
    // A checkout re-entered under a new cart id is ONE row on that page (the canonical duplicate rule), so those duplicate rows are left out here too.
    const dups = await cachedDuplicateCheckoutIds(prisma, { start: new Date(0) });
    const notDup: Prisma.AbandonmentWhereInput = dups.length > 0 ? { id: { notIn: dups } } : {};
    const counted = await Promise.all(
      ids.map(async (id) => {
        const [total, pending] = await Promise.all([
          prisma.abandonment.count({ where: { ...notDup, lead: { ownerId: id } } }),
          prisma.abandonment.count({ where: { ...notDup, lead: { ownerId: id, workingStatus: { in: ["NEW", "ASSIGNED"] } } } }),
        ]);
        return [id, { total, pending }] as const;
      }),
    );
    const allTimeBy = new Map(counted);
    const pendingBy = { get: (id: string) => allTimeBy.get(id)?.pending };
    const totalBy = { get: (id: string) => allTimeBy.get(id)?.total };

    // --- per salesperson
    const salespeople = team.map((p) => {
      const stats = leadStats.get(p.id)!;
      const c = finalize(perPerson.get(p.id));
      const productiveMs = [...(productivity.get(p.id)?.values() ?? [])].reduce((a, b) => a + b, 0);
      return {
        id: p.id,
        name: p.name,
        username: p.username,
        email: p.email,
        accountStatus: p.status,
        workStatus: statuses.get(p.id) ?? WorkStatus.OFFLINE,
        ...stats,
        pendingForCalling: pendingBy.get(p.id) ?? 0,
        totalLeadsAllTime: totalBy.get(p.id) ?? 0,
        ...c,
        productiveMs,
        ...salesOut(salesByPerson.get(p.id)),
      };
    });

    // --- per day (team total + per salesperson)
    const daily = days.map((date) => {
      const dayMap = perDay.get(date) ?? new Map();
      const total = { ...emptyCounts(), leadSet: new Set<string>() };
      const bySalesperson: Record<string, CallCounts & ReturnType<typeof salesOut> & { productiveMs: number; interested: number; converted: number }> = {};
      let productiveMs = 0;
      const daySales = emptySales();
      for (const p of team) {
        const cell = dayMap.get(p.id);
        const pMs = productivity.get(p.id)?.get(date) ?? 0;
        productiveMs += pMs;
        const personSales = salesByDay.get(`${p.id}|${date}`) ?? emptySales();
        mergeSales(daySales, personSales);
        bySalesperson[p.id] = {
          ...finalize(cell),
          ...salesOut(personSales),
          productiveMs: pMs,
          interested: interestedByDay.get(`${p.id}|${date}`) ?? 0,
          converted: convertedByDay.get(`${p.id}|${date}`) ?? 0,
        };
        if (cell) {
          total.calls += cell.calls;
          total.connected += cell.connected;
          total.notConnected += cell.notConnected;
          total.failed += cell.failed;
          total.talkTimeSec += cell.talkTimeSec;
          cell.leadSet.forEach((id: string) => total.leadSet.add(id));
        }
      }
      return {
        date,
        ...finalize(total),
        productiveMs,
        ...salesOut(daySales),
        interested: Object.values(bySalesperson).reduce((a, b) => a + b.interested, 0),
        converted: Object.values(bySalesperson).reduce((a, b) => a + b.converted, 0),
        bySalesperson,
      };
    });

    // --- team KPIs
    const sum = (pick: (s: (typeof salespeople)[number]) => number) => salespeople.reduce((a, s) => a + pick(s), 0);
    const allLeadIds = new Set<string>();
    for (const c of calls) if (c.leadId && matchesCall(classify(c.status))) allLeadIds.add(c.leadId);
    const stages = leads.map(leadStages);
    const totalLeads = leads.length;
    const contacted = stages.filter((x) => x.contacted).length;
    const previousTotalLeads = prevCohort.filter((l) => matchesLeadStatus(l, f.leadStatus)).length;
    const kpis = {
      /** Every lead received in the period (arrival time), assigned or not: assignedLeads + unassignedLeads. */
      receivedLeads: cohort.length + unassigned[0],
      previousReceivedLeads: prevCohort.length + unassigned[1],
      /** Received in the period and now with a salesperson (each lead once, under its current owner). */
      assignedLeads: cohort.length,
      previousAssignedLeads: prevCohort.length,
      /** Received in the period and still without a salesperson. */
      unassignedLeads: unassigned[0],
      /** Assigned leads matching the lead-status filter - the base for the contacted / converted rates. */
      totalLeads,
      previousTotalLeads,
      notContacted: totalLeads - contacted,
      contacted,
      interested: stages.filter((x) => x.interested).length,
      converted: stages.filter((x) => x.converted).length,
      callsMade: sum((s) => s.calls),
      connectedCalls: sum((s) => s.connected),
      notConnectedCalls: sum((s) => s.notConnected),
      failedCalls: sum((s) => s.failed),
      uniqueLeadsContacted: allLeadIds.size,
      talkTimeSec: sum((s) => s.talkTimeSec),
      productiveMs: sum((s) => s.productiveMs),
      ...salesOut(teamSales),
      previousOrders: prevTeamSales.orders,
      previousRevenue: prevTeamSales.revenue / 100,
    };

    return {
      range: { from: f.from, to: f.to, days: days.length, tzOffsetMinutes: tz },
      filters: { callStatus: f.callStatus, leadStatus: f.leadStatus, salespersonId: f.salespersonId ?? null, sourceId: f.sourceId ?? null, segmentId: f.segmentId ?? null },
      sources,
      targets: { conversionRatePercent: TEAM_CONVERSION_TARGET_PERCENT, productiveMsPerDay: PRODUCTIVE_TARGET_MS },
      team: allTeam.map((p) => ({ id: p.id, name: p.name, username: p.username })),
      kpis,
      salespeople,
      products,
      daily,
      single,
    };
  }

  // Latest things this salesperson did: calls, lead activity and shift starts, newest first.
  private async recentActivity(userId: string) {
    const [calls, activities, sessions] = await Promise.all([
      prisma.call.findMany({
        where: { agentId: userId, leadId: { not: null } },
        orderBy: { createdAt: "desc" },
        take: 15,
        select: {
          id: true,
          status: true,
          durationSeconds: true,
          startedAt: true,
          createdAt: true,
          lead: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
      prisma.activity.findMany({
        where: {
          actorId: userId,
          type: { in: [ActivityType.STATUS_CHANGE, ActivityType.ASSIGNMENT, ActivityType.INTERESTED, ActivityType.ORDER_CREATED] },
        },
        orderBy: { createdAt: "desc" },
        take: 15,
        select: { id: true, type: true, title: true, createdAt: true },
      }),
      prisma.workSession.findMany({
        where: { userId },
        orderBy: { startedAt: "desc" },
        take: 5,
        select: { id: true, startedAt: true },
      }),
    ]);

    const items = [
      ...calls.map((c) => ({
        id: `call-${c.id}`,
        at: (c.startedAt ?? c.createdAt).toISOString(),
        kind: "CALL" as const,
        title: `Called ${[c.lead?.firstName, c.lead?.lastName].filter(Boolean).join(" ")}`,
        detail: classify(c.status) === "connected" ? "Connected" : classify(c.status) === "failed" ? "Failed" : "Not connected",
        durationSec: classify(c.status) === "connected" ? (c.durationSeconds ?? 0) : null,
        leadId: c.lead?.id ?? null,
      })),
      ...activities.map((a) => ({
        id: `act-${a.id}`,
        at: a.createdAt.toISOString(),
        kind: "ACTIVITY" as const,
        title: a.title ?? a.type.replace(/_/g, " ").toLowerCase(),
        detail: null,
        durationSec: null,
        leadId: null,
      })),
      ...sessions.map((s) => ({
        id: `sess-${s.id}`,
        at: s.startedAt.toISOString(),
        kind: "SESSION" as const,
        title: "Productivity session started",
        detail: null,
        durationSec: null,
        leadId: null,
      })),
    ];
    return items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20);
  }
}

export const defaultTzOffset = REPORT_TZ_OFFSET_MINUTES;
export const managerAnalyticsService = new ManagerAnalyticsService();
