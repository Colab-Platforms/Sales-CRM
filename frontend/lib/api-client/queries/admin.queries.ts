import { queryOptions } from "@tanstack/react-query";
import { adminApi } from "../endpoints/admin.api";

export const adminKeys = {
  all: ["admin"] as const,
  managers: () => [...adminKeys.all, "managers"] as const,
  salespersons: () => [...adminKeys.all, "salespersons"] as const,
  recruiters: () => [...adminKeys.all, "recruiters"] as const,
  hr: () => [...adminKeys.all, "hr"] as const,
  admins: () => [...adminKeys.all, "admins"] as const,
  accessSections: () => [...adminKeys.all, "access-sections"] as const,
  groups: () => [...adminKeys.all, "groups"] as const,
  group: (groupId: string) => [...adminKeys.all, "groups", groupId] as const,
};

export function managersQueryOptions() {
  return queryOptions({
    queryKey: adminKeys.managers(),
    queryFn: adminApi.listManagers,
  });
}

export function adminSalespersonsQueryOptions() {
  return queryOptions({
    queryKey: adminKeys.salespersons(),
    queryFn: adminApi.listSalespersons,
  });
}

/** The grantable Admin Panel sections (the list the server enforces), for the Manage Access dialog. */
export function accessSectionsQueryOptions() {
  return queryOptions({
    queryKey: adminKeys.accessSections(),
    queryFn: adminApi.listAccessSections,
    staleTime: 5 * 60_000,
  });
}

export function recruitersQueryOptions() {
  return queryOptions({
    queryKey: adminKeys.recruiters(),
    queryFn: adminApi.listRecruiters,
  });
}

export function hrQueryOptions() {
  return queryOptions({
    queryKey: adminKeys.hr(),
    queryFn: adminApi.listHr,
  });
}

export function adminsQueryOptions() {
  return queryOptions({
    queryKey: adminKeys.admins(),
    queryFn: adminApi.listAdmins,
  });
}

export function adminGroupsQueryOptions() {
  return queryOptions({
    queryKey: adminKeys.groups(),
    queryFn: adminApi.listGroups,
  });
}
