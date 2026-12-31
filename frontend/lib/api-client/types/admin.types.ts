export interface ManagerUser {
  id: string;
  name: string;
  username: string;
  phone: string | null;
  role: "MANAGER";
  status: string;
}

export interface CreateManagerPayload {
  name: string;
  username: string;
  password: string;
  phone: string;
}

export interface UpdateManagerPayload {
  username?: string;
  name?: string;
  phone?: string;
  status?: "ACTIVE" | "INACTIVE";
}

export interface SalespersonUser {
  id: string;
  name: string;
  username: string;
  phone: string | null;
  role: "SALESPERSON";
  status: string;
  reportingManager: { id: string; name: string; username: string } | null;
  /** Extra Admin Panel sections this telecaller holds (Team Lead access), by section key. */
  sectionAccess?: string[];
}

/** One grantable Admin Panel section, as the server lists them. */
export interface AccessSection {
  key: string;
  label: string;
  description: string;
  href: string;
}

export interface SalespersonAccess {
  userId: string;
  name: string;
  sections: string[];
}

export interface CreateSalespersonPayload {
  name: string;
  username: string;
  password: string;
  phone: string;
  reportingManagerId: string;
}

export interface UpdateSalespersonPayload {
  username?: string;
  name?: string;
  phone?: string;
  status?: "ACTIVE" | "INACTIVE";
  reportingManagerId?: string;
}

export interface ResetPasswordPayload {
  password: string;
}

export interface HrUser {
  id: string;
  name: string;
  username: string;
  phone: string | null;
  role: "HR";
  status: string;
}

export interface CreateHrPayload {
  name: string;
  username: string;
  password: string;
  phone: string;
}

export interface AdminUser {
  id: string;
  name: string;
  username: string;
  email: string | null;
  phone: string | null;
  role: "ADMIN";
  status: string;
}

export interface CreateAdminPayload {
  name: string;
  username: string;
  email: string;
  password: string;
  phone: string;
}

/** Edit an Admin: profile and status only (no password, no role). Send only what changed. */
export interface UpdateAdminPayload {
  name?: string;
  username?: string;
  email?: string;
  phone?: string;
  status?: "ACTIVE" | "INACTIVE";
}

export interface GroupMemberUser {
  id: string;
  name: string;
  username: string;
  phone: string | null;
  status: string;
}

export interface GroupMember {
  id: string;
  userId: string;
  isActive: boolean;
  joinedAt: string;
  user: GroupMemberUser;
}

export interface GroupManager {
  id: string;
  name: string;
  username: string;
}

export interface Group {
  id: string;
  name: string;
  description: string | null;
  managerId: string;
  manager: GroupManager;
  status: string;
  createdAt: string;
  updatedAt: string;
  members: GroupMember[];
}

export interface CreateGroupPayload {
  name: string;
  description?: string;
  managerId: string;
}

export interface UpdateGroupPayload {
  name?: string;
  description?: string;
  status?: "ACTIVE" | "INACTIVE";
  managerId?: string;
}

export interface AddSalespersonPayload {
  name: string;
  username: string;
  password: string;
  phone: string;
}

export interface AddExistingMemberPayload {
  userId: string;
}

export interface RecruiterUser {
  id: string;
  name: string;
  username: string;
  phone: string | null;
  role: "RECRUITER";
  status: string;
}

export interface CreateRecruiterPayload {
  name: string;
  username: string;
  password: string;
  phone: string;
}

export interface UpdateRecruiterPayload {
  name?: string;
  phone?: string;
  status?: "ACTIVE" | "INACTIVE";
}

export interface RecruiterUser {
  id: string;
  name: string;
  username: string;
  phone: string | null;
  role: "RECRUITER";
  status: string;
}

export interface CreateRecruiterPayload {
  name: string;
  username: string;
  password: string;
  phone: string;
}

export interface UpdateRecruiterPayload {
  name?: string;
  phone?: string;
  status?: "ACTIVE" | "INACTIVE";
}

export interface DeleteUsersResult {
  deleted: Array<{ id: string; name: string; role: string }>;
  refused: Array<{ id: string; name: string | null; role: string | null; reason: string }>;
}
