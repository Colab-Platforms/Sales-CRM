"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { leadApi } from "@/lib/api-client/endpoints/lead.api";
import { leadKeys } from "@/lib/api-client/queries/lead.queries";
import { adminSalespersonsQueryOptions } from "@/lib/api-client/queries/admin.queries";
import { mySalespersonsQueryOptions } from "@/lib/api-client/queries/manager.queries";
import { getErrorMessage } from "@/lib/api-client/client";
import { STATUS_LABELS, STATUS_ORDER } from "@/lib/status";
import type { LeadWorkingStatus } from "@/lib/api-client/types/dashboard.types";
import type { AssignPlanGroup, AssignPlanResult, LeadIdFilter } from "@/lib/api-client/types/lead.types";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

// ASSIGN TELECALLERS (Leads page): pick leads (the ticked ones, or whole status categories), pick telecallers for each, choose round robin or manual counts, review the split, confirm.
// The split shown is computed by the server (preview) and saved by the same server code in one transaction, so what is confirmed is exactly what is saved.

type Mode = "ROUND_ROBIN" | "MANUAL";
type Pool = { key: string; label: string; salespersonIds: Set<string>; mode: Mode; counts: Record<string, string> };

const n = (v: number) => v.toLocaleString("en-IN");
const newPool = (key: string, label: string): Pool => ({ key, label, salespersonIds: new Set(), mode: "ROUND_ROBIN", counts: {} });
const CATEGORIES = STATUS_ORDER.filter((s) => s !== ("DEACTIVATED" as string));

export function AssignTelecallersDialog({
  open,
  onOpenChange,
  leadIds,
  baseFilter,
  selectionFilter = null,
  selectionCount,
  isAdmin,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The leads ticked on the page; when there are some, only they are assigned. */
  leadIds: string[];
  /** The page's current filters (campaign segment, search ...): a status category is "that status within these filters". */
  baseFilter: LeadIdFilter | null;
  /** "Select all N leads matching the filter": the whole filtered result is the one pool (the server resolves the ids). */
  selectionFilter?: LeadIdFilter | null;
  selectionCount?: number;
  isAdmin: boolean;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const all = useQuery({ ...adminSalespersonsQueryOptions(), enabled: open && isAdmin });
  const mine = useQuery({ ...mySalespersonsQueryOptions(), enabled: open && !isAdmin });
  const telecallers = useMemo(
    () => (isAdmin ? (all.data ?? []).filter((s) => s.status === "ACTIVE").map((s) => ({ id: s.id, name: s.name })) : (mine.data ?? []).map((s) => ({ id: s.id, name: s.name }))),
    [isAdmin, all.data, mine.data],
  );
  const loadError = isAdmin ? all.error : mine.error;
  const isLoadingTelecallers = isAdmin ? all.isPending && !all.error : mine.isPending && !mine.error;

  const ticked = leadIds.length > 0 || Boolean(selectionFilter);
  const selectedTotal = selectionFilter ? (selectionCount ?? 0) : leadIds.length;
  const [statuses, setStatuses] = useState<Set<LeadWorkingStatus>>(new Set());
  const [pools, setPools] = useState<Record<string, Pool>>({});
  const [review, setReview] = useState<AssignPlanResult | null>(null);

  // reset every time the dialog opens (state adjusted during render, not in an effect)
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setStatuses(new Set());
      setPools({});
      setReview(null);
    }
  }

  const keys = ticked ? ["selected"] : CATEGORIES.filter((s) => statuses.has(s));
  const labelOf = (key: string) => (key === "selected" ? "Selected leads" : STATUS_LABELS[key as LeadWorkingStatus]);
  const poolOf = (key: string): Pool => pools[key] ?? newPool(key, labelOf(key));
  const patch = (key: string, change: (p: Pool) => Pool) => {
    setReview(null);
    setPools((prev) => ({ ...prev, [key]: change(prev[key] ?? newPool(key, labelOf(key))) }));
  };

  // how many leads each category holds (within the page's filters), for the manual counts check
  const totals = useQuery({
    queryKey: [...leadKeys.all, "assign-totals", baseFilter, [...statuses].sort()],
    queryFn: async () => {
      const out: Record<string, number> = {};
      for (const s of statuses) out[s] = (await leadApi.listLeads({ page: 1, limit: 1, ...(baseFilter ?? {}), workingStatus: s })).pagination.total;
      return out;
    },
    enabled: open && !ticked && statuses.size > 0,
  });
  const totalOf = (key: string): number | null => (key === "selected" ? selectedTotal : (totals.data?.[key] ?? null));

  const groupFor = (key: string, expectedTotal?: number): AssignPlanGroup => {
    const p = poolOf(key);
    const ids = [...p.salespersonIds];
    return {
      label: labelOf(key),
      ...(key === "selected" ? (selectionFilter ? { filter: selectionFilter } : { leadIds }) : { filter: { ...(baseFilter ?? {}), workingStatus: key as LeadWorkingStatus } as LeadIdFilter }),
      ...(expectedTotal !== undefined ? { expectedTotal } : {}),
      mode: p.mode,
      salespersonIds: ids,
      ...(p.mode === "MANUAL" ? { counts: ids.map((salespersonId) => ({ salespersonId, count: Number(p.counts[salespersonId] || 0) })) } : {}),
    };
  };

  /** What is wrong with a pool's inputs (null = ready to preview). */
  const problemOf = (key: string): string | null => {
    const p = poolOf(key);
    if (p.salespersonIds.size === 0) return "Choose at least one telecaller.";
    if (p.mode === "MANUAL") {
      const counts = [...p.salespersonIds].map((id) => p.counts[id] ?? "");
      if (counts.some((c) => c !== "" && !/^\d+$/.test(c))) return "Counts must be whole numbers.";
      const sum = counts.reduce((a, c) => a + Number(c || 0), 0);
      const total = totalOf(key);
      if (total !== null && sum !== total) return `The counts add up to ${n(sum)}, but ${n(total)} lead(s) are selected. They must be equal.`;
    }
    if (totalOf(key) === 0) return "There are no leads in this category.";
    return null;
  };
  const problems = keys.map((k) => [k, problemOf(k)] as const);
  const ready = keys.length > 0 && problems.every(([, p]) => p === null);

  const previewMutation = useMutation({ mutationFn: () => leadApi.assignPlan(keys.map((k) => groupFor(k)), false), onSuccess: setReview });
  const [progress, setProgress] = useState<{ processed: number; total: number } | null>(null);
  const confirmMutation = useMutation({
    // A big save is a server-side job (chunked, one transaction per chunk): start it, then poll. A lost poll is only retried - the job keeps running, and repeating a finished chunk changes nothing.
    mutationFn: async () => {
      const r = await leadApi.assignPlan(keys.map((k, i) => groupFor(k, review!.groups[i]!.total)), true);
      if (!r.job) return { assignedCount: r.assignedCount ?? 0, unchangedCount: r.unchangedCount ?? 0 };
      let misses = 0;
      setProgress({ processed: 0, total: r.job.total });
      for (;;) {
        await new Promise((res) => setTimeout(res, 1500));
        try {
          const j = await leadApi.assignJob(r.job.id);
          misses = 0;
          setProgress({ processed: j.processed, total: j.total });
          if (j.status === "FAILED") throw new Error(j.error ?? "The assignment stopped.");
          if (j.status === "DONE") return { assignedCount: j.assignedCount, unchangedCount: j.unchangedCount };
        } catch (e) {
          if (e instanceof Error && e.message && /already assigned|stopped/.test(e.message)) throw e;
          if (++misses >= 20) throw new Error("Lost contact with the server while the assignment was running. It may still be running or may have finished: check the leads, then run it again if needed - leads already assigned are skipped.");
        }
      }
    },
    onSuccess: (r) => {
      setProgress(null);
      const unchanged = r.unchangedCount ?? 0;
      toast.success(`${n(r.assignedCount ?? 0)} lead(s) assigned${unchanged > 0 ? `, ${n(unchanged)} already with that telecaller` : ""}.`);
      void queryClient.invalidateQueries({ queryKey: leadKeys.all });
      onDone();
    },
    onError: () => {
      setProgress(null);
      void queryClient.invalidateQueries({ queryKey: leadKeys.all });
    },
  });
  const error = previewMutation.error ?? confirmMutation.error;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[640px]" data-testid="assign-telecallers-dialog">
          <DialogHeader>
            <DialogTitle>Assign Telecallers</DialogTitle>
            <DialogDescription>
              {ticked ? `${n(selectedTotal)} selected lead(s).` : "Choose the status categories to assign. Leads already assigned are moved to the new telecaller (reassigned)."}
            </DialogDescription>
          </DialogHeader>

          {review ? (
            <div className="space-y-3" data-testid="assign-summary">
              <p className="text-sm font-medium">Assignment summary: {n(review.total)} lead(s)</p>
              {review.groups.map((g) => (
                <div key={g.label} className="sketch-outline space-y-1 p-3 text-sm">
                  <p className="font-medium">{g.label}: {n(g.total)} lead(s), {g.mode === "ROUND_ROBIN" ? "equal distribution" : "manual counts"}</p>
                  <ul className="space-y-0.5">
                    {g.distribution.map((d) => (
                      <li key={d.salespersonId} className="flex justify-between"><span>{d.name}</span><span className="font-semibold tabular-nums">{n(d.count)}</span></li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ) : (
            <div className="space-y-4">
              {loadError ? <p className="text-sm text-destructive">{getErrorMessage(loadError, "Failed to load telecallers.")}</p> : null}
              {!ticked ? (
                <fieldset className="space-y-1.5">
                  <legend className="text-sm font-medium">Status categories</legend>
                  <div className="flex flex-wrap gap-2">
                    {CATEGORIES.map((s) => (
                      <label key={s} className="sketch-outline flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-sm has-checked:border-primary/60 has-checked:bg-primary/8">
                        <input type="checkbox" checked={statuses.has(s)} onChange={(e) => { setReview(null); setStatuses((prev) => { const next = new Set(prev); if (e.target.checked) next.add(s); else next.delete(s); return next; }); }} />
                        {STATUS_LABELS[s]}
                      </label>
                    ))}
                  </div>
                </fieldset>
              ) : null}

              {keys.map((key) => {
                const p = poolOf(key);
                const total = totalOf(key);
                const problem = problemOf(key);
                return (
                  <section key={key} className="sketch-outline space-y-3 p-3" data-testid={`assign-pool-${key}`}>
                    <p className="text-sm font-medium">{labelOf(key)}{total !== null ? ` — ${n(total)} lead(s)` : ""}</p>
                    <div className="space-y-1">
                      <Label>Telecallers</Label>
                      <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto">
                        {isLoadingTelecallers ? <span className="text-xs text-muted-foreground">Loading telecallers…</span> : null}
                        {!isLoadingTelecallers && !loadError && telecallers.length === 0 ? <span className="text-xs text-muted-foreground">No active telecallers available.</span> : null}
                        {telecallers.map((t) => (
                          <label key={t.id} className="flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-sm has-checked:border-primary/60 has-checked:bg-primary/8">
                            <input type="checkbox" checked={p.salespersonIds.has(t.id)} onChange={(e) => patch(key, (q) => { const next = new Set(q.salespersonIds); if (e.target.checked) next.add(t.id); else next.delete(t.id); return { ...q, salespersonIds: next }; })} />
                            {t.name}
                          </label>
                        ))}
                      </div>
                    </div>
                    {p.salespersonIds.size > 1 ? (
                      <div className="grid grid-cols-2 gap-2">
                        {([["ROUND_ROBIN", "Equal distribution"], ["MANUAL", "Manual counts"]] as const).map(([m, label]) => (
                          <label key={m} className="sketch-outline flex cursor-pointer items-center gap-2 px-3 py-2 text-sm font-medium has-checked:border-primary/60 has-checked:bg-primary/8">
                            <input type="radio" name={`mode-${key}`} checked={p.mode === m} onChange={() => patch(key, (q) => ({ ...q, mode: m }))} />
                            {label}
                          </label>
                        ))}
                      </div>
                    ) : null}
                    {p.mode === "MANUAL" && p.salespersonIds.size > 1 ? (
                      <div className="grid grid-cols-2 gap-2">
                        {[...p.salespersonIds].map((id) => (
                          <div key={id} className="space-y-1">
                            <Label htmlFor={`count-${key}-${id}`} className="text-xs">{telecallers.find((t) => t.id === id)?.name}</Label>
                            <Input id={`count-${key}-${id}`} inputMode="numeric" value={p.counts[id] ?? ""} onChange={(e) => patch(key, (q) => ({ ...q, counts: { ...q.counts, [id]: e.target.value.trim() } }))} />
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {p.salespersonIds.size > 0 && problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
                  </section>
                );
              })}
            </div>
          )}

          {error ? <p role="alert" className="text-sm text-destructive">{getErrorMessage(error, "Could not assign the leads.")}</p> : null}

          <DialogFooter>
            {review ? (
              <>
                <Button variant="outline" onClick={() => { setReview(null); confirmMutation.reset(); }} disabled={confirmMutation.isPending}>Back</Button>
                <Button onClick={() => confirmMutation.mutate()} disabled={confirmMutation.isPending} data-testid="assign-confirm">{confirmMutation.isPending ? (progress ? `Assigning… ${n(progress.processed)} of ${n(progress.total)}` : "Assigning…") : "Confirm assignment"}</Button>
              </>
            ) : (
              <>
                <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
                <Button onClick={() => previewMutation.mutate()} disabled={!ready || previewMutation.isPending} data-testid="assign-preview">{previewMutation.isPending ? "Checking…" : "Review assignment"}</Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
