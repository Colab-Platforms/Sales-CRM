import { isDeepStrictEqual } from "node:util";
import { normalizeMobile } from "@/lib/leadIdentity.js";
import { FOLLOW_UP_TASK_TYPES } from "../../tasks/tasks.followup.js";
import type { Db } from "../../integrations/integrations.common.js";
import { lplStatus, type Submission } from "./lpl.rows.js";

type Details = Submission["lead"]["importData"]["lpl"];
type StoredRow = { lplKey?: string; lpl?: Details };

// Only overwrite a CRM field when its source cells changed since the last sync.
export function changedFields(previous: Details, row: Submission, currentStatus: string) {
  const { lead } = row;
  const next = lead.importData.lpl;
  const patch: Partial<Omit<typeof lead, "importData">> = {};
  if (previous.name !== next.name || (!next.name && previous.shopName !== next.shopName)) {
    patch.firstName = lead.firstName;
    patch.lastName = lead.lastName;
  }
  if (previous.mobile !== next.mobile || (!normalizeMobile(next.mobile) && previous.whatsapp !== next.whatsapp)) {
    patch.mobile = lead.mobile;
    patch.normalizedMobile = lead.normalizedMobile;
  }
  if (previous.city !== next.city || previous.state !== next.state) patch.location = lead.location;
  if (previous.question !== next.question) patch.requirement = lead.requirement;
  if (previous.status !== next.status && currentStatus !== "DEACTIVATED") {
    const wasSheetStatus = previous.status && lplStatus(previous.status) === currentStatus;
    const status = lplStatus(next.status) ?? (wasSheetStatus ? "NEW" : null);
    if (status && status !== currentStatus) patch.workingStatus = status;
  }
  return patch;
}

type Change = {
  id: string;
  data: Submission["lead"]["importData"];
  patch: ReturnType<typeof changedFields>;
};

// A single batch handles the initial backfill. Presence checks let a user clear
// a sheet cell without clearing fields that weren't edited.
export async function applyChanges(tx: Db, changes: Change[]) {
  await tx.$executeRaw`
    UPDATE leads AS l SET
      first_name = COALESCE(c.patch->>'firstName', l.first_name),
      last_name = CASE WHEN c.patch ? 'lastName' THEN c.patch->>'lastName' ELSE l.last_name END,
      mobile = COALESCE(c.patch->>'mobile', l.mobile),
      normalized_mobile = COALESCE(c.patch->>'normalizedMobile', l.normalized_mobile),
      location = CASE WHEN c.patch ? 'location' THEN c.patch->>'location' ELSE l.location END,
      requirement = CASE WHEN c.patch ? 'requirement' THEN c.patch->>'requirement' ELSE l.requirement END,
      working_status = COALESCE((c.patch->>'workingStatus')::lead_working_status, l.working_status),
      import_data = l.import_data || c.data,
      updated_at = NOW()
    FROM jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) AS c(id uuid, data jsonb, patch jsonb)
    WHERE l.id = c.id`;
  const statusChanges = changes.filter(c => c.patch.workingStatus);
  if (statusChanges.length) {
    await tx.task.updateMany({
      where: { leadId: { in: statusChanges.map(c => c.id) }, status: "PENDING", type: { in: [...FOLLOW_UP_TASK_TYPES] } },
      data: { status: "COMPLETED", completedAt: new Date() },
    });
  }
  await tx.activity.createMany({
    data: changes.map(({ id, patch }) => ({
      leadId: id,
      type: patch.workingStatus ? "STATUS_CHANGE" as const : "LEAD_UPDATED" as const,
      // The handoff reads this marker: a status typed in the sheet counts as Yash's disposition.
      ...(patch.workingStatus && { metadata: { source: "LPL_SHEET" } }),
      title: patch.workingStatus ? "LPL status changed to " + patch.workingStatus : "Lead updated from Google Sheets (LPL)",
    })),
  });
}

export async function matchSubmissions(tx: Db, sourceId: string, rows: Submission[], seen: Set<string>) {
  const existing = await tx.lead.findMany({
    where: { sourceId }, select: { id: true, importData: true, workingStatus: true },
  });
  const byKey = new Map<string, typeof existing[number]>();
  const legacy = new Map<string, typeof existing[number] | null>();
  for (const lead of existing) {
    const stored = lead.importData as StoredRow | null;
    if (!stored?.lpl) continue;
    if (stored.lplKey) byKey.set(stored.lplKey, lead);
    else {
      const stamp = stored.lpl.timestamp;
      legacy.set(stamp, legacy.has(stamp) ? null : lead);
    }
  }
  const fresh: Submission[] = [];
  const changes: Change[] = [];
  const migrated: Submission[] = [];
  const issues: { row: number; reason: string }[] = [];
  for (const row of rows) {
    const data = row.lead.importData;
    const match = byKey.get(row.key) ?? legacy.get(data.lpl.timestamp);
    if (match === null) {
      issues.push({ row: row.rowNumber, reason: "Multiple older leads have this timestamp." });
      continue;
    }
    if (!match) {
      // Deleting a CRM lead deliberately leaves its receipt behind.
      if (!seen.has(row.key) && !seen.has(row.legacyKey)) fresh.push(row);
      continue;
    }
    const stored = match.importData as StoredRow;
    if (stored.lplKey && isDeepStrictEqual(stored.lpl, data.lpl)) continue;
    if (!stored.lplKey) migrated.push(row);
    changes.push({ id: match.id, data, patch: changedFields(stored.lpl!, row, match.workingStatus) });
  }
  return { fresh, changes, migrated, issues };
}
