"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CheckList } from "@/components/orders/column-filter";
import { getErrorMessage } from "@/lib/api-client/client";
import { assignableTelecallersQueryOptions, poolAutoAssignConfigQueryOptions } from "@/lib/api-client/queries/abandonment.queries";
import { useSetPoolAutoAssignMutation } from "@/lib/api-client/mutations/abandonment.mutations";

// Admin only. New abandoned leads rotate through the telecallers ticked here (Aayush -> Arun -> Aryan -> Aayush ...), whether or not they are clocked in. Saving only stores the list and the switch:
// it never assigns or moves any existing lead, and manual assignment keeps working exactly as before. See backend's autoAssignAbandonedFromPool.
function PoolPickerDialog({ open, onOpenChange, initialSelected, onSave, saving }: { open: boolean; onOpenChange: (open: boolean) => void; initialSelected: string[]; onSave: (userIds: string[]) => void; saving: boolean }) {
  const telecallers = useQuery({ ...assignableTelecallersQueryOptions(), enabled: open });
  const [selected, setSelected] = useState<string[]>(initialSelected);
  const all = telecallers.data?.map((t) => t.id) ?? [];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setSelected(initialSelected);
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Telecallers for automatic assignment</DialogTitle>
          <DialogDescription>Each new abandoned lead goes to the next ticked telecaller, in the order ticked, then round again. Leads already in the CRM are not changed.</DialogDescription>
        </DialogHeader>
        {telecallers.isPending ? <Skeleton className="h-24 w-full" /> : null}
        {telecallers.error ? <p role="alert" className="text-sm text-destructive">{getErrorMessage(telecallers.error, "Failed to load telecallers.")}</p> : null}
        {telecallers.data ? (
          <>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span data-testid="pool-selected-count">{selected.length} selected</span>
              <span className="flex gap-1">
                <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(all)} disabled={saving || all.length === 0}>Select all</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setSelected([])} disabled={saving || selected.length === 0}>Clear</Button>
              </span>
            </div>
            <CheckList options={telecallers.data.map((t) => ({ value: t.id, label: t.name }))} selected={selected} onChange={setSelected} emptyText="No active telecallers found" />
          </>
        ) : null}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button size="sm" onClick={() => onSave(selected)} disabled={saving || selected.length === 0} data-testid="pool-save">Save &amp; turn on</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PoolAutoAssignCard() {
  const query = useQuery(poolAutoAssignConfigQueryOptions());
  const mutation = useSetPoolAutoAssignMutation();
  const [open, setOpen] = useState(false);

  if (query.isPending) return <Skeleton className="h-16 w-full" />;
  if (query.error) return null;
  const config = query.data;
  const onError = (err: unknown) => toast.error(getErrorMessage(err, "Failed to update automatic assignment."));
  const skipped = config.members.filter((m) => !m.eligible);

  return (
    <>
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <p className="text-sm font-medium">Auto-assign to telecallers (round robin)</p>
              <Badge variant={config.enabled ? "default" : "secondary"}>{config.enabled ? "On" : "Off"}</Badge>
            </div>
            {!config.ready ? (
              <p className="text-sm text-muted-foreground">Not available yet: the database update for this feature has not been applied on this server.</p>
            ) : config.members.length === 0 ? (
              <p className="text-sm text-muted-foreground">No telecallers selected. Pick the telecallers who should receive every new abandoned lead in turn.</p>
            ) : (
              <>
                <p className="text-sm text-muted-foreground" data-testid="pool-members">
                  Rotation: {config.members.map((m) => (m.eligible ? m.name : `${m.name} (inactive, skipped)`)).join(" → ")}
                  {config.enabled && config.nextUserId ? ` · next: ${config.members.find((m) => m.userId === config.nextUserId)?.name}` : ""}
                </p>
                {config.enabled && skipped.length > 0 ? <p className="text-xs text-amber-600 dark:text-amber-400">{skipped.length} selected telecaller(s) are not active and receive nothing until reactivated.</p> : null}
              </>
            )}
          </div>
          {config.ready ? (
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => setOpen(true)} disabled={mutation.isPending}>{config.members.length > 0 ? "Manage telecallers" : "Select telecallers"}</Button>
              {config.members.length > 0 ? (
                <Button variant="outline" size="sm" disabled={mutation.isPending} onClick={() => mutation.mutate({ enabled: !config.enabled }, { onError })}>
                  {config.enabled ? "Turn off" : "Turn on"}
                </Button>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>
      <PoolPickerDialog
        open={open}
        onOpenChange={setOpen}
        initialSelected={config.members.map((m) => m.userId)}
        saving={mutation.isPending}
        onSave={(userIds) => mutation.mutate({ enabled: true, userIds }, { onError, onSuccess: () => { setOpen(false); toast.success("Automatic assignment saved. Existing leads were not changed."); } })}
      />
    </>
  );
}
