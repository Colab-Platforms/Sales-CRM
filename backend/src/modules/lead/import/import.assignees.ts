import { prisma } from "@/lib/prisma.js";
import { Role, UserStatus } from "../../../../generated/prisma/enums.js";
import { buildTelecallerIndex, type TelecallerIndex, type TelecallerRef } from "./import.status.js";

// The telecallers a file import may assign leads to: ACTIVE salespeople only. An Admin may use any of them; a Manager only their own team (the same team rule as the Manager's own bulk assignment).
export async function loadImportTelecallers(actor: { id: string; role: Role }): Promise<TelecallerIndex> {
  const users = await prisma.user.findMany({
    where: {
      role: Role.SALESPERSON,
      status: UserStatus.ACTIVE,
      ...(actor.role === Role.MANAGER ? { OR: [{ reportingManagerId: actor.id }, { groupMemberships: { some: { isActive: true, group: { managerId: actor.id, status: "ACTIVE" as const } } } }] } : {}),
    },
    select: { id: true, name: true, username: true, reportingManagerId: true, groupMemberships: { where: { isActive: true, group: { status: "ACTIVE" } }, select: { groupId: true, group: { select: { managerId: true } } }, take: 1 } },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  const refs: TelecallerRef[] = users.map((u) => ({ id: u.id, name: u.name, username: u.username, groupId: u.groupMemberships[0]?.groupId ?? null, teamManagerId: actor.role === Role.MANAGER ? actor.id : (u.groupMemberships[0]?.group.managerId ?? u.reportingManagerId ?? null) }));
  return buildTelecallerIndex(refs);
}
