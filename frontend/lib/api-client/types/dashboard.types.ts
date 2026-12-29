export type LeadWorkingStatus =
  | "NEW"
  | "ASSIGNED"
  | "RINGING"
  | "BUSY"
  | "CALL_BACK"
  | "FOLLOW_UP"
  | "SWITCHED_OFF"
  | "DND"
  | "NOT_REACHABLE"
  | "INTERESTED"
  | "NOT_INTERESTED"
  | "CONVERTED"
  | "CATALOG_SENT";

export type StatusCounts = Record<LeadWorkingStatus, number>;

export interface RecentLead {
  id: string;
  leadNumber: string;
  firstName: string;
  lastName: string | null;
  workingStatus: LeadWorkingStatus;
  priority: "LOW" | "MEDIUM" | "HIGH";
  updatedAt: string;
}

export interface SalespersonDashboard {
  role: "SALESPERSON";
  totalLeads: number;
  /** Own leads still waiting for a first call (NEW). Optional so an older server just hides the card. */
  pendingForCalling?: number;
  statusCounts: StatusCounts;
  recentLeads: RecentLead[];
}

export interface TeamMember {
  id: string;
  name: string;
  username: string;
  totalLeads: number;
  statusCounts: StatusCounts;
}

export interface ManagerDashboard {
  role: "MANAGER";
  groups: { id: string; name: string; status: string }[];
  totalLeads: number;
  statusCounts: StatusCounts;
  team: TeamMember[];
}

export interface AdminDashboard {
  role: "ADMIN";
  totalLeads: number;
  totalGroups: number;
  /** Leads no salesperson holds yet (the Leads page Status: Unassigned). Optional so an older server shows a dash. */
  unassignedLeads?: number;
  statusCounts: StatusCounts;
  usersByRole: { role: string; count: number }[];
}

export interface HrDashboard {
  role: "HR";
}

export type DashboardData = SalespersonDashboard | ManagerDashboard | AdminDashboard | HrDashboard;
