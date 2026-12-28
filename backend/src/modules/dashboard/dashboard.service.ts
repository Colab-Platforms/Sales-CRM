import { prisma } from "@/lib/prisma.js";
import { Role, LeadWorkingStatus } from "../../../generated/prisma/enums.js";
import type { AuthUser } from "@/middlewares/auth.js";
import { statusForRole } from "@/lib/leadStatusView.js";
import { leadListEligibility } from "@/modules/lead/lead.listing.js";
import { cachedDuplicateCheckoutIds } from "../orders/abandoned.dashboard.canonical.js";

type StatusCounts = Record<LeadWorkingStatus, number>;

function emptyStatusCounts(): StatusCounts {
  return {
    NEW: 0,
    ASSIGNED: 0,
    RINGING: 0,
    BUSY: 0,
    CALL_BACK: 0,
    FOLLOW_UP: 0,
    SWITCHED_OFF: 0,
    DND: 0,
    NOT_REACHABLE: 0,
    INTERESTED: 0,
    NOT_INTERESTED: 0,
    CONVERTED: 0,
    CATALOG_SENT: 0,
    DEACTIVATED: 0,
  };
}

function fillStatusCounts(rows: { workingStatus: LeadWorkingStatus; _count: { _all: number } }[]): StatusCounts {
  const counts = emptyStatusCounts();
  for (const row of rows) {
    counts[row.workingStatus] = row._count._all;
  }
  return counts;
}

// A deactivated customer (Part 8, WhatsApp Inbox: "Delete Customer") is excluded from every dashboard
// count below - "total leads"/status breakdowns represent the active pipeline, and a deactivated
// profile is no longer part of anyone's active workload. Their record itself is untouched; they simply
// stop being counted here, the same exclusion applied to the customer list/campaign audience
// (see customers.filters.ts's buildCustomerListWhere) and the WhatsApp Inbox (whatsapp.history.filters.ts).
const ACTIVE_LEAD: { workingStatus: { not: "DEACTIVATED" } } = { workingStatus: { not: "DEACTIVATED" } };

class DashboardService {
  async getDashboard(user: AuthUser) {
    switch (user.role) {
      case Role.SALESPERSON:
        return this.salespersonDashboard(user.id);
      case Role.MANAGER:
        return this.managerDashboard(user.id);
      case Role.ADMIN:
        return this.adminDashboard();
      case Role.HR:
        // HR only works within Team management — no dashboard widgets of its
        // own; the frontend redirects straight to /dashboard/groups.
        return { role: Role.HR };
      case Role.RECRUITER:
        // Recruiters work straight from their application queue; no dashboard widgets of their own.
        return { role: Role.RECRUITER };
    }
  }

  private async salespersonDashboard(userId: string) {
    // PENDING FOR CALLING: this salesperson's own abandoned leads (the queue they work) still waiting for a first call: status New, or Assigned which a salesperson sees as New, all time.
    // It is what the Abandoned Leads page lists with ?range=all&pending=true, so the card number and the list it opens agree. Contacted, converted and not-interested leads are not in these statuses.
    // (a checkout re-entered under a new cart id is one row on that page, so duplicates are left out here too)
    const dups = await cachedDuplicateCheckoutIds(prisma, { start: new Date(0) });
    const [pendingForCalling, statusRows, totalLeads, recentLeads] = await Promise.all([
      prisma.abandonment.count({ where: { ...(dups.length > 0 ? { id: { notIn: dups } } : {}), lead: { ownerId: userId, workingStatus: { in: ["NEW", "ASSIGNED"] } } } }),
      prisma.lead.groupBy({
        by: ["workingStatus"],
        where: { ownerId: userId, ...ACTIVE_LEAD },
        _count: { _all: true },
      }),
      prisma.lead.count({ where: { ownerId: userId, ...ACTIVE_LEAD } }),
      prisma.lead.findMany({
        where: { ownerId: userId, ...ACTIVE_LEAD },
        orderBy: { updatedAt: "desc" },
        take: 5,
        select: {
          id: true,
          leadNumber: true,
          firstName: true,
          lastName: true,
          workingStatus: true,
          priority: true,
          updatedAt: true,
        },
      }),
    ]);

    // A salesperson never sees ASSIGNED: those leads count as NEW.
    const statusCounts = fillStatusCounts(statusRows);
    statusCounts.NEW += statusCounts.ASSIGNED;
    statusCounts.ASSIGNED = 0;

    return {
      role: Role.SALESPERSON,
      totalLeads,
      pendingForCalling,
      statusCounts,
      recentLeads: recentLeads.map((lead) => ({ ...lead, workingStatus: statusForRole(lead.workingStatus, Role.SALESPERSON) })),
    };
  }

  private async managerDashboard(userId: string) {
    const groups = await prisma.group.findMany({
      where: { managerId: userId },
      include: {
        members: {
          where: { isActive: true },
          include: { user: { select: { id: true, name: true, username: true } } },
        },
      },
    });

    const groupIds = groups.map((g) => g.id);
    const memberIds = [...new Set(groups.flatMap((g) => g.members.map((m) => m.userId)))];

    const [statusRows, totalLeads, perSalespersonRows] = await Promise.all([
      prisma.lead.groupBy({
        by: ["workingStatus"],
        where: { OR: [{ groupId: { in: groupIds } }, { ownerId: { in: memberIds } }], ...ACTIVE_LEAD },
        _count: { _all: true },
      }),
      prisma.lead.count({
        where: { OR: [{ groupId: { in: groupIds } }, { ownerId: { in: memberIds } }], ...ACTIVE_LEAD },
      }),
      prisma.lead.groupBy({
        by: ["ownerId", "workingStatus"],
        where: { ownerId: { in: memberIds }, ...ACTIVE_LEAD },
        _count: { _all: true },
      }),
    ]);

    // A salesperson can be an active member of more than one of this manager's
    // groups, which would otherwise duplicate them in `team` (and break React's
    // key uniqueness on the dashboard) — dedupe by id, keeping the first hit.
    const teamMembers = Array.from(
      new Map(groups.flatMap((g) => g.members.map((m) => m.user)).map((user) => [user.id, user])).values(),
    );

    const team = teamMembers.map((member) => {
      const rows = perSalespersonRows.filter((r) => r.ownerId === member.id);
      const counts = fillStatusCounts(
        rows.map((r) => ({ workingStatus: r.workingStatus, _count: r._count })),
      );
      const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
      return { ...member, totalLeads: total, statusCounts: counts };
    });

    return {
      role: Role.MANAGER,
      groups: groups.map((g) => ({ id: g.id, name: g.name, status: g.status })),
      totalLeads,
      statusCounts: fillStatusCounts(statusRows),
      team,
    };
  }

  private async adminDashboard() {
    const [statusRows, totalLeads, usersByRole, totalGroups, unassignedLeads] = await Promise.all([
      prisma.lead.groupBy({ by: ["workingStatus"], where: ACTIVE_LEAD, _count: { _all: true } }),
      prisma.lead.count({ where: ACTIVE_LEAD }),
      prisma.user.groupBy({ by: ["role"], _count: { _all: true } }),
      prisma.group.count(),
      // UNASSIGNED = no salesperson holds the lead yet: exactly the Leads page's Status "Unassigned" option (Lead stage, no abandoned-cart record, not deactivated).
      // It is NOT the New status, which also includes leads a salesperson already owns.
      prisma.lead.count({ where: { ownerId: null, ...ACTIVE_LEAD, ...leadListEligibility() } }),
    ]);

    return {
      role: Role.ADMIN,
      totalLeads,
      totalGroups,
      unassignedLeads,
      statusCounts: fillStatusCounts(statusRows),
      usersByRole: usersByRole.map((r) => ({ role: r.role, count: r._count._all })),
    };
  }
}

export default DashboardService;