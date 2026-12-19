"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { mySalespersonsQueryOptions } from "@/lib/api-client/queries/manager.queries";
import { abandonmentKeys, assignableTelecallersQueryOptions } from "@/lib/api-client/queries/abandonment.queries";
import { useAuthStore } from "@/stores/auth-store";
import { abandonmentApi } from "@/lib/api-client/endpoints/abandonment.api";
import { getErrorMessage } from "@/lib/api-client/client";
import type { AbandonmentAssignPlanPayload, AbandonmentAssignPlanResult } from "@/lib/api-client/types/abandonment.types";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";

type Method = "EQUAL" | "ROUND_ROBIN" | "MANUAL";
const n = (v: number) => v.toLocaleString("en-IN");

/** Equal split of `total` over `k` people: the counts differ by at most one, the first (total mod k) people get the extra lead (7,277 over 3 = 2,426 / 2,426 / 2,425). */
export function equalCounts(total: number, k: number): number[] {
  return k <= 0 ? [] : Array.from({ length: k }, (_, i) => Math.floor(total / k) + (i < total % k ? 1 : 0));
}

/** What is being assigned: the ticked leads, or everything the page's filters match (minus the few un-ticked since). Thousands of ids are never sent. */
export type AssignSelection = { abandonmentIds: string[] } | { filters: Record<string, unknown>; excludeIds: string[] };

/**
 * Assign abandoned leads to telecallers - any number of leads, already-assigned ones included (they are REASSIGNED: the previous assignment is closed and the new one recorded).
 * Tick the telecallers, choose Equal (as evenly as possible) or Manual (a lead count per telecaller), check the server's preview, confirm. A big save runs on the server in chunks with live progress;
 * a lead already with its telecaller is skipped, so repeating a save never duplicates history.
 */
export function AssignAbandonmentSalespersonDialog({
  open,
  onOpenChange,
  selection,
  count,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selection: AssignSelection;
  count: number;
  onDone: () => void;
}) {
  const role = useAuthStore((s) => s.user?.role);
  const direct = role === "ADMIN" || role === "HR";
  const managerTeam = useQuery({ ...mySalespersonsQueryOptions(), enabled: open && !direct });
  const allTelecallers = useQuery({ ...assignableTelecallersQueryOptions(), enabled: open && direct });
  const { data: salespersons, isPending, error: loadError } = direct ? allTelecallers : managerTeam;
  const queryClient = useQueryClient();
  const [method, setMethod] = useState<Method>("EQUAL");
  const [chosen, setChosen] = useState<string[]>([]);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [review, setReview] = useState<AbandonmentAssignPlanResult | null>(null);
  const [result, setResult] = useState<{ assignedCount: number; unchangedCount: number } | null>(null);
  const [progress, setProgress] = useState<{ processed: number; total: number } | null>(null);

  const team = useMemo(() => salespersons ?? [], [salespersons]);
  const nameOf = (id: string) => team.find((t) => t.id === id)?.name ?? "Telecaller";

  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setMethod("EQUAL");
      setChosen([]);
      setCounts({});
      setReview(null);
      setResult(null);
      setProgress(null);
    }
  }

  const equal = useMemo(() => equalCounts(count, chosen.length), [count, chosen.length]);
  const manualCounts = chosen.map((id) => ({ salespersonId: id, count: Number.parseInt(counts[id] ?? "", 10) || 0 }));
  const manualSum = manualCounts.reduce((s, c) => s + c.count, 0);
  const problem =
    count === 0 ? "No leads are selected." : chosen.length === 0 ? "Select at least one telecaller." : method === "MANUAL" && manualSum !== count ? `The counts add up to ${n(manualSum)}; ${n(count)} lead(s) are selected. They must be equal.` : null;

  function toggle(id: string, checked: boolean) {
    setChosen((prev) => (checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id)));
    setReview(null);
  }
  function splitEvenly() {
    setCounts(Object.fromEntries(chosen.map((id, i) => [id, String(equal[i] ?? 0)])));
    setReview(null);
  }

  const body = (apply: boolean, expectedTotal?: number): AbandonmentAssignPlanPayload => ({
    ...selection,
    mode: method,
    salespersonIds: chosen,
    ...(method === "MANUAL" ? { counts: manualCounts } : {}),
    ...(expectedTotal !== undefined ? { expectedTotal } : {}),
    apply,
  });

  const previewMutation = useMutation({ mutationFn: () => abandonmentApi.assignPlan(body(false)), onSuccess: setReview });
  const confirmMutation = useMutation({
    // A big save is a server-side job (chunked, one transaction per chunk): start it, then poll. A lost poll is only retried; repeating a finished chunk changes nothing.
    mutationFn: async () => {
      const r = await abandonmentApi.assignPlan(body(true, review!.total));
      if (!r.job) return { assignedCount: r.assignedCount ?? 0, unchangedCount: r.unchangedCount ?? 0 };
      let misses = 0;
      setProgress({ processed: 0, total: r.job.total });
      for (;;) {
        await new Promise((res) => setTimeout(res, 1500));
        try {
          const j = await abandonmentApi.assignJob(r.job.id);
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
      setResult(r);
      toast.success(`${n(r.assignedCount)} abandoned lead(s) assigned${r.unchangedCount ? `; ${n(r.unchangedCount)} already belonged to that telecaller` : ""}.`);
      void queryClient.invalidateQueries({ queryKey: abandonmentKeys.all });
    },
    onError: () => {
      setProgress(null);
      void queryClient.invalidateQueries({ queryKey: abandonmentKeys.all });
    },
  });
  const error = previewMutation.error ?? confirmMutation.error;
  const busy = previewMutation.isPending || confirmMutation.isPending;

  function close() {
    if (busy) return;
    if (result) onDone();
    else onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      {open ? (
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>{result ? "Assignment saved" : "Assign Salesperson"}</DialogTitle>
            <DialogDescription>{n(count)} abandoned lead(s) selected. Leads that already have a telecaller are reassigned.</DialogDescription>
          </DialogHeader>

          {result ? (
            <div className="space-y-3" data-testid="assign-result">
              <p className="text-sm">
                <span className="font-semibold">{n(result.assignedCount)}</span> lead{result.assignedCount === 1 ? "" : "s"} assigned
                {result.unchangedCount ? `, ${n(result.unchangedCount)} already belonged to the chosen telecaller` : ""}.
              </p>
              <div className="sketch-outline divide-y text-sm">
                {review?.groups[0]?.distribution.map((d) => (
                  <div key={d.salespersonId} className="flex items-center justify-between px-3 py-2" data-testid="assign-result-row">
                    <span>{d.name || nameOf(d.salespersonId)}</span>
                    <span className="tabular-nums"><span className="font-semibold">{n(d.count)}</span> lead{d.count === 1 ? "" : "s"}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-2.5" role="radiogroup" aria-label="Distribution">
                {(["EQUAL", "ROUND_ROBIN", "MANUAL"] as const).map((m) => (
                  <label key={m} className="sketch-outline flex cursor-pointer items-center gap-2.5 px-3 py-2.5 text-sm font-medium has-checked:border-primary/60 has-checked:bg-primary/8">
                    <input type="radio" name="assign-mode" checked={method === m} disabled={busy} onChange={() => { setMethod(m); setReview(null); }} />
                    {m === "EQUAL" ? "Equal distribution" : m === "ROUND_ROBIN" ? "Round Robin" : "Manual distribution"}
                  </label>
                ))}
              </div>
              <p className="text-xs text-muted-foreground" data-testid="mode-help">
                {method === "MANUAL" ? "Tick the telecallers and enter how many leads each gets. The numbers must add up to the selected leads." : method === "ROUND_ROBIN" ? "Tick the telecallers. The leads are dealt one by one in turn (first, second, third, first, second ...), in the order ticked." : "Tick the telecallers. Each gets the same number of leads, in blocks; any remainder goes to the first telecallers ticked."}
              </p>

              {loadError ? <p className="text-sm text-destructive">{getErrorMessage(loadError, "Failed to load telecallers.")}</p> : null}
              {!isPending && !loadError && team.length === 0 ? <p className="text-sm text-muted-foreground">{direct ? "No active telecallers found." : "No salespeople report to you yet."}</p> : null}

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label>Telecallers ({chosen.length} selected)</Label>
                  <div className="flex gap-1">
                    <Button type="button" size="sm" variant="ghost" onClick={() => { setChosen(team.map((t) => t.id)); setReview(null); }} disabled={team.length === 0 || busy}>Select all</Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => { setChosen([]); setCounts({}); setReview(null); }} disabled={chosen.length === 0 || busy}>Clear</Button>
                  </div>
                </div>
                <div className="sketch-outline max-h-56 space-y-0.5 overflow-y-auto p-1.5">
                  {team.map((sp) => {
                    const on = chosen.includes(sp.id);
                    const idx = chosen.indexOf(sp.id);
                    return (
                      <div key={sp.id} className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm hover:bg-muted">
                        <label className="flex flex-1 cursor-pointer items-center gap-2.5">
                          <input type="checkbox" checked={on} disabled={busy} onChange={(e) => toggle(sp.id, e.target.checked)} />
                          <span className="flex-1">{sp.name}{sp.groupName ? ` — ${sp.groupName}` : ""}</span>
                        </label>
                        {on && method !== "MANUAL" ? <span className="text-xs tabular-nums text-muted-foreground" data-testid="equal-count">{method === "ROUND_ROBIN" ? `#${idx + 1} · ` : ""}{n(equal[idx] ?? 0)} lead(s)</span> : null}
                        {on && method === "MANUAL" ? (
                          <input
                            type="number"
                            min={0}
                            inputMode="numeric"
                            aria-label={`Leads for ${sp.name}`}
                            className="h-8 w-24 rounded-md border bg-background px-2 text-right text-sm tabular-nums"
                            value={counts[sp.id] ?? ""}
                            disabled={busy}
                            onChange={(e) => { setCounts((prev) => ({ ...prev, [sp.id]: e.target.value })); setReview(null); }}
                          />
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                {method === "MANUAL" && chosen.length > 0 ? (
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span data-testid="manual-sum">{n(manualSum)} of {n(count)} lead(s) allocated</span>
                    <Button type="button" size="sm" variant="outline" onClick={splitEvenly} disabled={busy}>Split evenly</Button>
                  </div>
                ) : null}
              </div>

              {review ? (
                <div className="space-y-1.5" data-testid="assign-preview">
                  <Label>Preview: {n(review.total)} lead(s) will be assigned</Label>
                  <div className="sketch-outline divide-y text-sm">
                    {review.groups[0]?.distribution.map((d) => (
                      <div key={d.salespersonId} className="flex items-center justify-between px-3 py-1.5" data-testid="assign-preview-row">
                        <span>{d.name || nameOf(d.salespersonId)}</span>
                        <span className="tabular-nums"><span className="font-semibold">{n(d.count)}</span> lead{d.count === 1 ? "" : "s"}</span>
                      </div>
                    ))}
                  </div>
                  <p className="text-xs text-muted-foreground">Leads that already belong to one of these telecallers are skipped; the others are moved to their new telecaller.</p>
                </div>
              ) : null}

              {progress ? (
                <p role="status" className="text-sm" data-testid="assign-progress">Assigning… {n(progress.processed)} of {n(progress.total)}. Keep this window open; you can also leave it, the assignment continues on the server.</p>
              ) : null}
              {problem && chosen.length > 0 ? <p className="text-xs text-muted-foreground" data-testid="assign-problem">{problem}</p> : null}
              {error ? <p className="text-sm text-destructive" role="alert">{getErrorMessage(error, "Failed to assign abandoned leads.")}</p> : null}
            </div>
          )}

          <DialogFooter>
            {result ? (
              <Button onClick={close}>Done</Button>
            ) : (
              <>
                <Button variant="outline" onClick={close} disabled={busy}>Cancel</Button>
                {review ? (
                  <Button onClick={() => confirmMutation.mutate()} disabled={busy} data-testid="assign-confirm">
                    {confirmMutation.isPending ? "Assigning..." : `Confirm: assign ${n(review.total)} lead${review.total === 1 ? "" : "s"}`}
                  </Button>
                ) : (
                  <Button onClick={() => previewMutation.mutate()} disabled={Boolean(problem) || busy} data-testid="assign-preview-button">
                    {previewMutation.isPending ? "Checking..." : "Preview"}
                  </Button>
                )}
              </>
            )}
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
