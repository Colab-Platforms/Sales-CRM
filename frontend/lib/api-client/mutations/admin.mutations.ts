import { useMutation, useQueryClient } from "@tanstack/react-query";
import { adminApi } from "../endpoints/admin.api";
import { adminKeys } from "../queries/admin.queries";
import type {
  CreateManagerPayload,
  CreateSalespersonPayload,
  SalespersonAccess,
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
} from "../types/admin.types";

export function useCreateManagerMutation() {
  const queryClient = useQueryClient();

  return useMutation<ManagerUser, unknown, CreateManagerPayload>({
    mutationFn: (payload) => adminApi.createManager(payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.managers() });
    },
  });
}

export function useUpdateManagerMutation() {
  const queryClient = useQueryClient();

  return useMutation<ManagerUser, unknown, { id: string; payload: UpdateManagerPayload }>({
    mutationFn: ({ id, payload }) => adminApi.updateManager(id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.managers() });
    },
  });
}

export function useDeleteUsersMutation() {
  const queryClient = useQueryClient();

  return useMutation<DeleteUsersResult, unknown, string[]>({
    mutationFn: (ids) => adminApi.deleteUsers(ids),
    // Lists, group member pickers and anything else under the admin keys must stop showing deleted accounts.
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.all });
    },
  });
}

export function useDeactivateManagerMutation() {
  const queryClient = useQueryClient();

  return useMutation<ManagerUser, unknown, string>({
    mutationFn: (id) => adminApi.deactivateManager(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.managers() });
    },
  });
}

export function useResetManagerPasswordMutation() {
  return useMutation<ManagerUser, unknown, { id: string; payload: ResetPasswordPayload }>({
    mutationFn: ({ id, payload }) => adminApi.resetManagerPassword(id, payload),
  });
}

export function useCreateSalespersonMutation() {
  const queryClient = useQueryClient();

  return useMutation<SalespersonUser, unknown, CreateSalespersonPayload>({
    mutationFn: (payload) => adminApi.createSalesperson(payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.salespersons() });
    },
  });
}

export function useUpdateSalespersonMutation() {
  const queryClient = useQueryClient();

  return useMutation<SalespersonUser, unknown, { id: string; payload: UpdateSalespersonPayload }>({
    mutationFn: ({ id, payload }) => adminApi.updateSalesperson(id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.salespersons() });
    },
  });
}

/** Replaces the telecaller's extra Admin Panel sections (an empty list revokes them all). */
export function useSetSalespersonAccessMutation() {
  const queryClient = useQueryClient();

  return useMutation<SalespersonAccess, unknown, { id: string; sections: string[] }>({
    mutationFn: ({ id, sections }) => adminApi.setSalespersonAccess(id, sections),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.salespersons() });
    },
  });
}

export function useResetSalespersonPasswordMutation() {
  return useMutation<SalespersonUser, unknown, { id: string; payload: ResetPasswordPayload }>({
    mutationFn: ({ id, payload }) => adminApi.resetSalespersonPassword(id, payload),
  });
}

export function useCreateHrMutation() {
  const queryClient = useQueryClient();

  return useMutation<HrUser, unknown, CreateHrPayload>({
    mutationFn: (payload) => adminApi.createHr(payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.hr() });
    },
  });
}

export function useResetHrPasswordMutation() {
  return useMutation<HrUser, unknown, { id: string; payload: ResetPasswordPayload }>({
    mutationFn: ({ id, payload }) => adminApi.resetHrPassword(id, payload),
  });
}

export function useResetAdminPasswordMutation() {
  return useMutation<AdminUser, unknown, { id: string; payload: ResetPasswordPayload }>({
    mutationFn: ({ id, payload }) => adminApi.resetAdminPassword(id, payload),
  });
}

export function useUpdateAdminMutation() {
  const queryClient = useQueryClient();

  return useMutation<AdminUser, unknown, { id: string; payload: UpdateAdminPayload }>({
    mutationFn: ({ id, payload }) => adminApi.updateAdmin(id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.admins() });
    },
  });
}

export function useCreateAdminMutation() {
  const queryClient = useQueryClient();

  return useMutation<AdminUser, unknown, CreateAdminPayload>({
    mutationFn: (payload) => adminApi.createAdmin(payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.admins() });
    },
  });
}

export function useCreateAdminGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation<Group, unknown, CreateGroupPayload>({
    mutationFn: (payload) => adminApi.createGroup(payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.groups() });
    },
  });
}

export function useUpdateAdminGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation<Group, unknown, { groupId: string; payload: UpdateGroupPayload }>({
    mutationFn: ({ groupId, payload }) => adminApi.updateGroup(groupId, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.groups() });
    },
  });
}

export function useDeleteAdminGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation<Group, unknown, string>({
    mutationFn: (groupId) => adminApi.deleteGroup(groupId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.groups() });
    },
  });
}

export function useAddSalespersonToGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation<SalespersonUser, unknown, { groupId: string; payload: AddSalespersonPayload }>({
    mutationFn: ({ groupId, payload }) => adminApi.addSalespersonToGroup(groupId, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.groups() });
      queryClient.invalidateQueries({ queryKey: adminKeys.salespersons() });
    },
  });
}

export function useAddExistingSalespersonToGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation<SalespersonUser, unknown, { groupId: string; payload: AddExistingMemberPayload }>({
    mutationFn: ({ groupId, payload }) => adminApi.addExistingSalespersonToGroup(groupId, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.groups() });
      queryClient.invalidateQueries({ queryKey: adminKeys.salespersons() });
    },
  });
}

export function useRemoveSalespersonFromGroupMutation() {
  const queryClient = useQueryClient();

  return useMutation<void, unknown, { groupId: string; userId: string }>({
    mutationFn: ({ groupId, userId }) => adminApi.removeSalespersonFromGroup(groupId, userId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.groups() });
      queryClient.invalidateQueries({ queryKey: adminKeys.salespersons() });
    },
  });
}

export function useCreateRecruiterMutation() {
  const queryClient = useQueryClient();

  return useMutation<RecruiterUser, unknown, CreateRecruiterPayload>({
    mutationFn: (payload) => adminApi.createRecruiter(payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.recruiters() });
    },
  });
}

export function useUpdateRecruiterMutation() {
  const queryClient = useQueryClient();

  return useMutation<RecruiterUser, unknown, { id: string; payload: UpdateRecruiterPayload }>({
    mutationFn: ({ id, payload }) => adminApi.updateRecruiter(id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: adminKeys.recruiters() });
    },
  });
}

export function useResetRecruiterPasswordMutation() {
  return useMutation<RecruiterUser, unknown, { id: string; payload: ResetPasswordPayload }>({
    mutationFn: ({ id, payload }) => adminApi.resetRecruiterPassword(id, payload),
  });
}
