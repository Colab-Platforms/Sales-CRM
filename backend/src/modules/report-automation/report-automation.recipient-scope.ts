// Who a Manager may message from Report Automation (Daily report and Customer Message). Admin: anyone. Everyone else: only a number that belongs to their own team, so a typed number can never reach
// another team's customer or an outsider. "Team" = the CRM leads the user may see (the same lead scope as the Leads page), the active members of the groups the user runs, and the user's own number.
import { prisma } from "@/lib/prisma.js";
import { getLeadScope, getManagerTeam, type DbClient } from "@/lib/leadScope.js";
import { normalizeMobile } from "@/lib/leadIdentity.js";
import { Role } from "../../../generated/prisma/enums.js";
import type { AuthUser } from "@/middlewares/auth.js";

export const OUT_OF_TEAM_MESSAGE = "These numbers do not belong to your team, so nothing was sent or saved:";

const keyOf = (phone: string | null | undefined) => normalizeMobile(phone) ?? (phone ?? "").trim();

/** The numbers (from `phones`) that this user may NOT message. Empty = all allowed. Admin: always empty. A number that cannot be recognised as a phone number is never allowed for a non-Admin. */
export async function outOfTeamPhones(user: Pick<AuthUser, "id" | "role">, phones: string[], db: DbClient = prisma): Promise<string[]> {
  if (user.role === Role.ADMIN) return [];
  const wanted = [...new Set(phones.map(keyOf))].filter(Boolean);
  if (wanted.length === 0) return [];
  if (user.role !== Role.MANAGER) return wanted; // route gate already refuses these roles; never allow here either
  const allowed = new Set<string>();
  const scope = await getLeadScope(user as AuthUser, db);
  const leads = await db.lead.findMany({ where: { AND: [scope, { OR: [{ normalizedMobile: { in: wanted } }, { mobile: { in: wanted } }] }] }, select: { mobile: true, normalizedMobile: true } });
  for (const l of leads) { allowed.add(keyOf(l.normalizedMobile)); allowed.add(keyOf(l.mobile)); }
  const team = await getManagerTeam(user.id, db);
  const staff = await db.user.findMany({ where: { id: { in: [user.id, ...team.members.map((m) => m.id)] }, phone: { not: null } }, select: { phone: true } });
  for (const s of staff) allowed.add(keyOf(s.phone));
  return wanted.filter((p) => !allowed.has(p));
}

/** Throws-style helper: returns the refusal text, or null when every number is allowed. Only the last 4 digits are shown. */
export async function recipientRefusal(user: Pick<AuthUser, "id" | "role">, phones: string[], db: DbClient = prisma): Promise<string | null> {
  const bad = await outOfTeamPhones(user, phones, db);
  return bad.length === 0 ? null : `${OUT_OF_TEAM_MESSAGE} ${bad.map((p) => `…${p.replace(/\D/g, "").slice(-4)}`).join(", ")}.`;
}
