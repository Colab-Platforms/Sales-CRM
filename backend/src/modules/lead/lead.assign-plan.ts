import { roundRobinPlan } from "../abandonment/abandonment.assign-plan.js";

// PLANNING of "Assign telecallers" on the Leads page: WHO gets WHICH lead, decided before anything is written, so the preview the user confirms is exactly what is saved.
// Pure functions (no database). One GROUP is one pool of leads (a status category, or the leads the user ticked) with its own telecallers and its own mode.
//   ROUND_ROBIN - the leads, in the order given, are dealt one by one across the telecallers, always starting with the first: 100 leads over 3 = 34 / 33 / 33.
//   EQUAL       - the same counts as round robin (as even as possible, the first telecallers get the remainder), but handed out in BLOCKS: the first telecaller gets the first block of leads, and so on.
//   MANUAL      - the user states how many leads each telecaller gets; the counts must add up to the pool exactly. The leads are handed out in order, telecaller by telecaller.

export type PlanMode = "ROUND_ROBIN" | "EQUAL" | "MANUAL";
export interface PlanGroupInput {
  label?: string;
  mode: PlanMode;
  salespersonIds: string[];
  counts?: { salespersonId: string; count: number }[];
}
export interface PlannedLead {
  leadId: string;
  salespersonId: string;
  type: PlanMode;
}

export class AssignPlanError extends Error {}

/** The plan for ONE group over `leadIds` (already in their final, deterministic order). */
export function planGroup(group: PlanGroupInput, leadIds: string[]): PlannedLead[] {
  const people = [...new Set(group.salespersonIds)];
  if (people.length === 0) throw new AssignPlanError("Choose at least one telecaller");
  if (leadIds.length === 0) throw new AssignPlanError("There are no leads in this selection");
  if (group.mode === "ROUND_ROBIN") return roundRobinPlan(leadIds, people).map((p) => ({ ...p, type: "ROUND_ROBIN" as const }));

  if (group.mode === "EQUAL") {
    const base = Math.floor(leadIds.length / people.length);
    const extra = leadIds.length % people.length;
    const out: PlannedLead[] = [];
    let at = 0;
    for (const [i, salespersonId] of people.entries()) for (let n = base + (i < extra ? 1 : 0); n > 0; n--) out.push({ leadId: leadIds[at++]!, salespersonId, type: "EQUAL" });
    return out;
  }

  const wanted = new Map<string, number>();
  for (const c of group.counts ?? []) {
    if (!people.includes(c.salespersonId)) throw new AssignPlanError("A count names a telecaller that is not selected");
    if (!Number.isInteger(c.count) || c.count < 0) throw new AssignPlanError("Each telecaller's count must be a whole number, 0 or more");
    if (wanted.has(c.salespersonId)) throw new AssignPlanError("A telecaller appears twice in the counts");
    wanted.set(c.salespersonId, c.count);
  }
  const total = [...wanted.values()].reduce((n, v) => n + v, 0);
  if (total !== leadIds.length) throw new AssignPlanError(`The counts add up to ${total}, but ${leadIds.length} leads are selected. They must be equal.`);
  const out: PlannedLead[] = [];
  let i = 0;
  for (const salespersonId of people) {
    for (let n = wanted.get(salespersonId) ?? 0; n > 0; n--) out.push({ leadId: leadIds[i++]!, salespersonId, type: "MANUAL" });
  }
  return out;
}

/** Per-telecaller counts of a plan, in the order the telecallers were chosen (telecallers with no lead included with 0). */
export function distribution(plan: PlannedLead[], salespersonIds: string[]): { salespersonId: string; count: number }[] {
  const counts = new Map<string, number>([...new Set(salespersonIds)].map((id) => [id, 0]));
  for (const p of plan) counts.set(p.salespersonId, (counts.get(p.salespersonId) ?? 0) + 1);
  return [...counts].map(([salespersonId, count]) => ({ salespersonId, count }));
}
