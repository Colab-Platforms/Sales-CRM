import { apiClient } from "../client";
import type { ApiEnvelope } from "../types/common.types";
import type {
  CreateManagerPayload,
  CreateSalespersonPayload,
  ManagerUser,
  ResetPasswordPayload,
  SalespersonUser,
  UpdateManagerPayload,
  UpdateSalespersonPayload,
  HrUser,
  RecruiterUser,
  CreateRecruiterPayload,
  UpdateRecruiterPayload,
  CreateHrPayload,
  AdminUser,
  CreateAdminPayload,
  UpdateAdminPayload,
  Group,
  CreateGroupPayload,
  UpdateGroupPayload,
  AddSalespersonPayload,
  AddExistingMemberPayload,
  DeleteUsersResult,
  AccessSection,
  SalespersonAccess,
} from "../types/admin.types";

export const adminApi = {
  async listManagers(): Promise<ManagerUser[]> {
    const res = await apiClient.get<ApiEnvelope<ManagerUser[]>>("/admin/managers");
    return res.data.data;
  },

  async createManager(payload: CreateManagerPayload): Promise<ManagerUser> {
    const res = await apiClient.post<ApiEnvelope<ManagerUser>>("/admin/managers", payload);
    return res.data.data;
  },

  async updateManager(id: string, payload: UpdateManagerPayload): Promise<ManagerUser> {
    const res = await apiClient.patch<ApiEnvelope<ManagerUser>>(`/admin/managers/${id}`, payload);
    return res.data.data;
  },

  /** Admin soft delete of one or many users of any role (max 100). Returns who was deleted and who was refused, with a reason each. */
  async deleteUsers(ids: string[]): Promise<DeleteUsersResult> {
    const res = await apiClient.post<ApiEnvelope<DeleteUsersResult>>("/admin/users/bulk-delete", { ids });
    return res.data.data;
  },

  async deactivateManager(id: string): Promise<ManagerUser> {
    const res = await apiClient.delete<ApiEnvelope<ManagerUser>>(`/admin/managers/${id}`);
    return res.data.data;
  },

  async resetManagerPassword(id: string, payload: ResetPasswordPayload): Promise<ManagerUser> {
    const res = await apiClient.patch<ApiEnvelope<ManagerUser>>(`/admin/managers/${id}/password`, payload);
    return res.data.data;
  },

  async listSalespersons(): Promise<SalespersonUser[]> {
    const res = await apiClient.get<ApiEnvelope<SalespersonUser[]>>("/admin/salespersons");
    return res.data.data;
  },

  async createSalesperson(payload: CreateSalespersonPayload): Promise<SalespersonUser> {
    const res = await apiClient.post<ApiEnvelope<SalespersonUser>>("/admin/salespersons", payload);
    return res.data.data;
  },

  async updateSalesperson(id: string, payload: UpdateSalespersonPayload): Promise<SalespersonUser> {
    const res = await apiClient.patch<ApiEnvelope<SalespersonUser>>(`/admin/salespersons/${id}`, payload);
    return res.data.data;
  },

  async resetSalespersonPassword(id: string, payload: ResetPasswordPayload): Promise<SalespersonUser> {
    const res = await apiClient.patch<ApiEnvelope<SalespersonUser>>(`/admin/salespersons/${id}/password`, payload);
    return res.data.data;
  },

  async listAccessSections(): Promise<AccessSection[]> {
    const res = await apiClient.get<ApiEnvelope<AccessSection[]>>("/admin/access/sections");
    return res.data.data;
  },

  async setSalespersonAccess(id: string, sections: string[]): Promise<SalespersonAccess> {
    const res = await apiClient.put<ApiEnvelope<SalespersonAccess>>(`/admin/salespersons/${id}/access`, { sections });
    return res.data.data;
  },

  async listRecruiters(): Promise<RecruiterUser[]> {
    const res = await apiClient.get<ApiEnvelope<RecruiterUser[]>>("/admin/recruiters");
    return res.data.data;
  },

  async createRecruiter(payload: CreateRecruiterPayload): Promise<RecruiterUser> {
    const res = await apiClient.post<ApiEnvelope<RecruiterUser>>("/admin/recruiters", payload);
    return res.data.data;
  },

  async updateRecruiter(id: string, payload: UpdateRecruiterPayload): Promise<RecruiterUser> {
    const res = await apiClient.patch<ApiEnvelope<RecruiterUser>>(`/admin/recruiters/${id}`, payload);
    return res.data.data;
  },

  async resetRecruiterPassword(id: string, payload: ResetPasswordPayload): Promise<RecruiterUser> {
    const res = await apiClient.patch<ApiEnvelope<RecruiterUser>>(`/admin/recruiters/${id}/password`, payload);
    return res.data.data;
  },

  async listHr(): Promise<HrUser[]> {
    const res = await apiClient.get<ApiEnvelope<HrUser[]>>("/admin/hr");
    return res.data.data;
  },

  async createHr(payload: CreateHrPayload): Promise<HrUser> {
    const res = await apiClient.post<ApiEnvelope<HrUser>>("/admin/hr", payload);
    return res.data.data;
  },

  async resetHrPassword(id: string, payload: ResetPasswordPayload): Promise<HrUser> {
    const res = await apiClient.patch<ApiEnvelope<HrUser>>(`/admin/hr/${id}/password`, payload);
    return res.data.data;
  },

  async resetAdminPassword(id: string, payload: ResetPasswordPayload): Promise<AdminUser> {
    const res = await apiClient.patch<ApiEnvelope<AdminUser>>(`/admin/admins/${id}/password`, payload);
    return res.data.data;
  },

  async listAdmins(): Promise<AdminUser[]> {
    const res = await apiClient.get<ApiEnvelope<AdminUser[]>>("/admin/admins");
    return res.data.data;
  },

  async updateAdmin(id: string, payload: UpdateAdminPayload): Promise<AdminUser> {
    const res = await apiClient.patch<ApiEnvelope<AdminUser>>(`/admin/admins/${id}`, payload);
    return res.data.data;
  },

  async createAdmin(payload: CreateAdminPayload): Promise<AdminUser> {
    const res = await apiClient.post<ApiEnvelope<AdminUser>>("/admin/admins", payload);
    return res.data.data;
  },

  async listGroups(): Promise<Group[]> {
    const res = await apiClient.get<ApiEnvelope<Group[]>>("/admin/groups");
    return res.data.data;
  },

  async getGroup(groupId: string): Promise<Group> {
    const res = await apiClient.get<ApiEnvelope<Group>>(`/admin/groups/${groupId}`);
    return res.data.data;
  },

  async createGroup(payload: CreateGroupPayload): Promise<Group> {
    const res = await apiClient.post<ApiEnvelope<Group>>("/admin/groups", payload);
    return res.data.data;
  },

  async updateGroup(groupId: string, payload: UpdateGroupPayload): Promise<Group> {
    const res = await apiClient.patch<ApiEnvelope<Group>>(`/admin/groups/${groupId}`, payload);
    return res.data.data;
  },

  async deleteGroup(groupId: string): Promise<Group> {
    const res = await apiClient.delete<ApiEnvelope<Group>>(`/admin/groups/${groupId}`);
    return res.data.data;
  },

  async addSalespersonToGroup(groupId: string, payload: AddSalespersonPayload): Promise<SalespersonUser> {
    const res = await apiClient.post<ApiEnvelope<SalespersonUser>>(`/admin/groups/${groupId}/members`, payload);
    return res.data.data;
  },

  async addExistingSalespersonToGroup(
    groupId: string,
    payload: AddExistingMemberPayload,
  ): Promise<SalespersonUser> {
    const res = await apiClient.post<ApiEnvelope<SalespersonUser>>(
      `/admin/groups/${groupId}/members/existing`,
      payload,
    );
    return res.data.data;
  },

  async removeSalespersonFromGroup(groupId: string, userId: string): Promise<void> {
    await apiClient.delete(`/admin/groups/${groupId}/members/${userId}`);
  },
};
