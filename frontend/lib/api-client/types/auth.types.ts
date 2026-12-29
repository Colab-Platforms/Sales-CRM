export type Role = "ADMIN" | "HR" | "MANAGER" | "SALESPERSON" | "RECRUITER";

export interface CurrentUser {
  id: string;
  name: string;
  username: string;
  role: Role;
  status: string;
  /** true only for a DEMO session (issued by the isolated demo service, never by /auth/login). */
  demo?: boolean;
  /** Modules this user may not use (per-user restriction set on the server; absent / empty for nearly everyone). */
  blockedModules?: string[];
  /** Extra Admin Panel sections an Admin granted to this telecaller (Team Lead access); empty / absent for everyone else. The server enforces them on every request. */
  sectionAccess?: string[];
  /** "ai_adoption" for a user of the AI Adoption side (lib/workspace.ts); absent for everyone in the main CRM. */
  workspace?: "ai_adoption";
}

export interface LoginPayload {
  username: string;
  password: string;
}

export interface LoginResult {
  user: CurrentUser;
  accessToken: string;
}

export interface ProfileReportingManager {
  id: string;
  name: string;
  username: string;
  phone: string | null;
}

export interface ProfileTeam {
  id: string;
  name: string;
  status: string;
  joinedAt: string;
}

export interface ProfileGroup {
  id: string;
  name: string;
  status: string;
  memberCount: number;
}

interface ProfileBase {
  id: string;
  name: string;
  username: string;
  email: string | null;
  phone: string | null;
  status: string;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface SalespersonProfile extends ProfileBase {
  role: "SALESPERSON";
  reportingManager: ProfileReportingManager | null;
  teams: ProfileTeam[];
  stats: { totalLeads: number };
}

export interface ManagerProfile extends ProfileBase {
  role: "MANAGER";
  groups: ProfileGroup[];
  teamMemberCount: number;
  stats: { totalLeads: number };
}

export interface AdminProfile extends ProfileBase {
  role: "ADMIN";
  orgOverview: {
    totalManagers: number;
    totalSalespersons: number;
    totalGroups: number;
    totalLeads: number;
  };
}

export interface HrProfile extends ProfileBase {
  role: "HR";
  orgOverview: {
    totalManagers: number;
    totalSalespersons: number;
    totalGroups: number;
  };
}

export interface RecruiterProfile extends ProfileBase {
  role: "RECRUITER";
  stats: { totalApplications: number };
}

export type UserProfile = SalespersonProfile | ManagerProfile | AdminProfile | HrProfile | RecruiterProfile;
