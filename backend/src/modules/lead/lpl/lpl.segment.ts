import { segmentKey } from "../../segments/segments.service.js";
import type { Db } from "../../integrations/integrations.common.js";
import { LplError } from "./lpl.rows.js";

// An LPL sheet submission is a distributor enquiry (shop name, shop kind, GST number, monthly order amount): the same
// audience as the distributor lists imported from Excel. Both therefore belong to the one "Distributors" campaign
// segment, so the Leads page's Campaign segment filter shows the sheet leads beside the imported ones.
//
// The segment is the admin's own (it already holds the imported distributors), so it is found by name, never created
// over. Creation is only for a database that has no such segment yet.
export const LPL_SEGMENT_NAME = "Distributors";
const LPL_SEGMENT_KEY = segmentKey(LPL_SEGMENT_NAME);

async function findSegment(tx: Db) {
  return tx.segment.findUnique({ where: { nameKey: LPL_SEGMENT_KEY }, select: { id: true } });
}

/** createMany + skipDuplicates: two syncs racing on a fresh database cannot fail on the unique name key. */
export async function ensureLplSegment(tx: Db): Promise<string> {
  const existing = await findSegment(tx);
  if (existing) return existing.id;
  await tx.segment.createMany({ data: [{ name: LPL_SEGMENT_NAME, nameKey: LPL_SEGMENT_KEY }], skipDuplicates: true });
  const made = await findSegment(tx);
  if (!made) throw new LplError("The Distributors segment could not be created.");
  return made.id;
}

/** Membership for leads the sync just created. Idempotent: a lead already in the segment (or put back there by hand) is left alone. */
export async function addToLplSegment(tx: Db, leadIds: string[]): Promise<number> {
  if (!leadIds.length) return 0;
  const segmentId = await ensureLplSegment(tx);
  const { count } = await tx.leadSegment.createMany({ data: leadIds.map(leadId => ({ leadId, segmentId })), skipDuplicates: true });
  return count;
}
