import { bucketToday } from "@/lib/leadBucket.js";
import { prisma } from "@/lib/prisma.js";
import { advisoryLock, type Db } from "../../integrations/integrations.common.js";
import { buildTelecallerIndex, resolveAssignee } from "../import/import.status.js";
import { leadListEligibility } from "../lead.listing.js";
import LeadService from "../lead.service.js";
import { LplError } from "./lpl.rows.js";

export const lplProvider = "GOOGLE_SHEETS_LPL";
const service = new LeadService();
const day = 86_400_000;

// Yash works 9:30 AM to 7:00 PM IST. Leads that arrive after 7 PM count as new for the next
// work day. bucketToday is the IST date at UTC midnight, so 7 PM IST is 13:30 UTC that day.
const shiftEnd = 13.5 * 3_600_000;

// The most recent 7 PM IST at or before now. Leads assigned before it are due for handoff.
export function lplCutoff(now: Date) {
  const today = bucketToday(now).getTime() + shiftEnd;
  return new Date(now.getTime() >= today ? today : today - day);
}

// The IST work day a lead belongs to: tomorrow once Yash's shift is over.
export function lplWorkDay(now: Date) {
  const today = bucketToday(now);
  return now.getTime() >= today.getTime() + shiftEnd ? new Date(today.getTime() + day) : today;
}

export async function lplTeam(tx: Db) {
  const users = await tx.user.findMany({
    where: { status: "ACTIVE", role: { in: ["SALESPERSON", "MANAGER"] } },
    select: {
      id: true, name: true, username: true, role: true,
      groupMemberships: {
        where: { isActive: true, group: { status: "ACTIVE" } },
        select: { groupId: true, group: { select: { managerId: true } } },
        orderBy: { groupId: "asc" },
      },
    },
  });
  const managerLogin = process.env.LPL_MANAGER_USERNAME?.trim();
  const managers = users.filter(user => user.role === "MANAGER" && (managerLogin
    ? user.username === managerLogin
    : user.name.trim().replace(/\s+/g, " ").toLowerCase() === "aditya tarkar"));
  if (managers.length !== 1) throw new LplError("Set LPL_MANAGER_USERNAME to the active CRM username for Aditya Tarkar.");
  const managerId = managers[0]!.id;
  const sales = users.filter(user => user.role === "SALESPERSON").map(user => ({
    id: user.id, name: user.name, username: user.username, teamManagerId: managerId,
    groupId: user.groupMemberships.find(m => m.group.managerId === managerId)?.groupId ?? null,
  }));
  const index = buildTelecallerIndex(sales);
  function resolve(name: "Yash" | "Arun" | "Chetan") {
    const key = "LPL_" + name.toUpperCase() + "_USERNAME";
    const login = process.env[key]?.trim();
    const match = resolveAssignee(name, index);
    const user = login ? sales.find(u => u.username === login) : match.kind === "ok" ? match.user : null;
    if (!user) throw new LplError("Set " + key + " to the active CRM username for " + name + ".");
    return user;
  }
  const yash = resolve("Yash");
  // Intake only needs Yash and the manager. Resolve the next owners at handoff time.
  function handoffTargets() {
    const arun = resolve("Arun");
    const chetan = resolve("Chetan");
    if (new Set([yash.id, arun.id, chetan.id]).size !== 3) {
      throw new LplError("Check the LPL usernames. Each salesperson needs a different CRM account.");
    }
    return { arun, chetan };
  }
  return { managerId, yash, handoffTargets };
}

export async function handoffLpl(now = new Date()) {
  const cutoff = lplCutoff(now);
  return prisma.$transaction(async tx => {
    // Serialize with imports and other server instances, including a simultaneous startup catch-up.
    await advisoryLock(tx, lplProvider);
    const source = await tx.source.findUnique({ where: { code: lplProvider }, select: { id: true, status: true } });
    if (source?.status !== "ACTIVE") return 0;
    const { managerId, yash, handoffTargets } = await lplTeam(tx);
    // Only the original automated assignment qualifies. A manual transfer, even back to
    // Yash, has a different assignment ID. Lock in the same order as admin assignments.
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT l.id FROM leads l
      JOIN lead_assignments a ON a.lead_id = l.id AND a.is_current AND a.user_id = l.owner_id
      WHERE l.source_id = ${source.id}::uuid AND l.owner_id = ${yash.id}::uuid
        AND l.assigned_manager_id = ${managerId}::uuid AND a.assigned_at < ${cutoff}
        AND l.working_status IN ('NEW', 'ASSIGNED', 'RINGING', 'CATALOG_SENT', 'BUSY')
        AND EXISTS (
          SELECT 1 FROM activities e WHERE e.lead_id = l.id AND e.reference_type = 'LeadAssignment'
            AND e.reference_id = a.id::text AND e.type = 'ASSIGNMENT' AND e.metadata->>'method' = 'LPL'
        )
      ORDER BY l.id FOR UPDATE OF l`;
    if (!locked.length) return 0;
    const { arun, chetan } = handoffTargets();
    const leads = await tx.lead.findMany({
      where: { id: { in: locked.map(row => row.id) }, ...leadListEligibility() },
      select: {
        id: true, ownerId: true, workingStatus: true,
        activities: {
          where: { type: "STATUS_CHANGE" }, orderBy: { createdAt: "desc" }, take: 1,
          select: { actorId: true, createdAt: true, metadata: true },
        },
      },
    });
    const assignments = leads.flatMap(lead => {
      const last = lead.activities[0];
      // A restart later in the day must leave work after the cutoff alone.
      if (last && last.createdAt >= cutoff) return [];
      const blank = lead.workingStatus === "NEW" || lead.workingStatus === "ASSIGNED";
      // A status counts when Yash set it in the CRM, when it came from the sheet (typed there
      // or present on import), but not when someone else changed it in the CRM.
      const fromSheet = !last || (last.metadata as { source?: string } | null)?.source === "LPL_SHEET";
      if (!blank && !fromSheet && last?.actorId !== yash.id) return [];
      const salesperson = blank ? chetan : arun;
      return [{ lead, salesperson, groupId: salesperson.groupId }];
    });
    if (assignments.length) await service.bulkAssignLeadsToSalesperson(tx, assignments, null, "LPL", now, lplWorkDay(now));
    return assignments.length;
  }, { timeout: 45_000 });
}

export function startLplHandoff(refresh: () => void) {
  async function run() {
    const now = new Date();
    let next = lplCutoff(now).getTime() + day;
    try {
      const count = await handoffLpl(now);
      if (count) {
        console.info("[LPL] Reassigned leads:", count);
        refresh();
      }
    } catch (error) {
      console.error("[LPL] Handoff failed.", error instanceof LplError ? error.message : "Retrying in 15 minutes.");
      next = Math.min(next, Date.now() + 15 * 60_000);
    }
    setTimeout(run, Math.max(0, next - Date.now())).unref();
  }
  void run();
}
