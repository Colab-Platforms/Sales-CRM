"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { accessSectionsQueryOptions } from "@/lib/api-client/queries/admin.queries";
import { useSetSalespersonAccessMutation } from "@/lib/api-client/mutations/admin.mutations";
import { getErrorMessage } from "@/lib/api-client/client";
import type { AccessSection, SalespersonUser } from "@/lib/api-client/types/admin.types";

/** "Standard telecaller" or "Team Lead - Reports, Attendance" - the labels come from the server's own list, so a renamed section reads right everywhere. */
export function accessSummary(granted: readonly string[] | undefined, catalog: readonly AccessSection[]): string {
  const keys = granted ?? [];
  if (keys.length === 0) return "Standard telecaller (no additional access)";
  const label = (key: string) => catalog.find((s) => s.key === key)?.label ?? key;
  return `Team Lead · ${keys.map(label).join(", ")}`;
}

/** Same set, whatever the order. */
export const sameSections = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((k) => b.includes(k));

/** One checkbox per grantable section. A pure view: the parent owns the selection. */
export function AccessChecklist({ catalog, selected, onToggle, disabled }: { catalog: readonly AccessSection[]; selected: readonly string[]; onToggle: (key: string) => void; disabled?: boolean }) {
  return (
    <ul className="space-y-2" aria-label="Admin Panel sections">
      {catalog.map((section) => {
        const id = `access-${section.key}`;
        return (
          <li key={section.key}>
            <label htmlFor={id} className="flex cursor-pointer items-start gap-3 rounded-lg border border-border/60 p-3 has-[:checked]:border-primary/50 has-[:checked]:bg-primary/5">
              <input
                id={id}
                type="checkbox"
                className="mt-0.5 size-4 cursor-pointer accent-primary"
                data-testid={`access-${section.key}`}
                checked={selected.includes(section.key)}
                disabled={disabled}
                onChange={() => onToggle(section.key)}
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium">{section.label}</span>
                <span className="block text-xs text-muted-foreground">{section.description}</span>
              </span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

/** Modal body for Users -> All Salespersons -> Manage Access. Saving replaces the telecaller's extra sections with exactly what is ticked (nothing ticked = revoke all). */
export function ManageAccessModalContent({ salesperson, onDone }: { salesperson: SalespersonUser; onDone: () => void }) {
  const catalogQuery = useQuery(accessSectionsQueryOptions());
  const save = useSetSalespersonAccessMutation();
  const current = salesperson.sectionAccess ?? [];
  const [selected, setSelected] = useState<string[]>(current);
  const catalog = catalogQuery.data ?? [];
  const unchanged = sameSections(selected, current);

  const toggle = (key: string) => setSelected((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));

  return (
    <DialogContent className="sm:max-w-[520px]">
      <DialogHeader>
        <DialogTitle>Manage Access</DialogTitle>
        <DialogDescription>
          Open Admin Panel sections to <span className="font-medium text-foreground">{salesperson.name}</span> without making them an Admin. They keep signing in with their own telecaller account.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="access-current">
          <span className="text-muted-foreground">Current access:</span>
          {current.length === 0 ? <Badge variant="secondary">Standard telecaller</Badge> : <Badge>Team Lead</Badge>}
          {catalog.length > 0 ? <span className="text-xs text-muted-foreground">{accessSummary(current, catalog)}</span> : null}
        </div>

        {catalogQuery.isPending ? (
          <div className="space-y-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : catalogQuery.error ? (
          <p className="text-sm text-destructive">{getErrorMessage(catalogQuery.error, "Could not load the sections.")}</p>
        ) : (
          <>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{selected.length} of {catalog.length} sections selected · read-only access</span>
              <span className="flex gap-3">
                <button type="button" className="underline-offset-2 hover:underline" onClick={() => setSelected(catalog.map((s) => s.key))}>Select all</button>
                <button type="button" className="underline-offset-2 hover:underline" onClick={() => setSelected([])}>Clear all</button>
              </span>
            </div>
            <AccessChecklist catalog={catalog} selected={selected} onToggle={toggle} disabled={save.isPending} />
            <p className="text-xs text-muted-foreground">
              Sections show data for every telecaller. User management, passwords, deletion, integrations and other Admin actions are never included.
            </p>
          </>
        )}
        {save.error ? <p className="text-sm text-destructive">{getErrorMessage(save.error, "Could not save access.")}</p> : null}
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone} disabled={save.isPending}>
          Cancel
        </Button>
        <Button
          type="button"
          disabled={save.isPending || catalogQuery.isPending || Boolean(catalogQuery.error) || unchanged}
          onClick={() =>
            save.mutate(
              { id: salesperson.id, sections: selected },
              {
                onSuccess: () => {
                  toast.success(selected.length === 0 ? `Additional access removed for ${salesperson.name}.` : `Access updated for ${salesperson.name}.`);
                  onDone();
                },
              },
            )
          }
        >
          {save.isPending ? "Saving..." : "Save Access"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
