"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { TableHead } from "@/components/ui/table";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import { getErrorMessage } from "@/lib/api-client/client";
import { useDeleteUsersMutation } from "@/lib/api-client/mutations/admin.mutations";
import type { DeleteUsersResult } from "@/lib/api-client/types/admin.types";

export interface SelectableUser {
  id: string;
  name: string;
  role: string;
}

/** Selection shared by every users table on the page. `requestDelete` opens the confirmation for exactly the given users. */
export interface UserSelection {
  currentUserId: string | undefined;
  isSelected: (id: string) => boolean;
  toggle: (user: SelectableUser) => void;
  setMany: (users: SelectableUser[], on: boolean) => void;
  requestDelete: (users: SelectableUser[]) => void;
}

const ROLE_LABEL: Record<string, string> = { ADMIN: "Admin", MANAGER: "Manager", HR: "HR", SALESPERSON: "Salesperson", RECRUITER: "Recruiter" };
export const roleLabel = (role: string | null) => (role ? (ROLE_LABEL[role] ?? role) : "Unknown");

export function RowCheckbox({ user, selection }: { user: SelectableUser; selection: UserSelection }) {
  const self = user.id === selection.currentUserId;
  return (
    <input
      type="checkbox"
      className="size-4 cursor-pointer accent-primary disabled:cursor-not-allowed"
      aria-label={`Select ${user.name}`}
      data-testid={`user-select-${user.id}`}
      checked={selection.isSelected(user.id)}
      disabled={self}
      title={self ? "You cannot delete your own account" : undefined}
      onChange={() => selection.toggle(user)}
    />
  );
}

/** First header cell of a table: selects / clears every selectable row in that table. */
export function HeaderCheckbox({ users, selection, label }: { users: SelectableUser[]; selection: UserSelection; label: string }) {
  const selectable = users.filter((u) => u.id !== selection.currentUserId);
  const chosen = selectable.filter((u) => selection.isSelected(u.id)).length;
  return (
    <TableHead className="w-10 pl-5">
      <input
        type="checkbox"
        className="size-4 cursor-pointer accent-primary disabled:cursor-not-allowed"
        aria-label={`Select all ${label}`}
        data-testid={`users-select-all-${label.toLowerCase()}`}
        checked={selectable.length > 0 && chosen === selectable.length}
        ref={(el) => {
          if (el) el.indeterminate = chosen > 0 && chosen < selectable.length;
        }}
        disabled={selectable.length === 0}
        onChange={(e) => selection.setMany(selectable, e.target.checked)}
      />
    </TableHead>
  );
}

export function RowDeleteButton({ user, selection }: { user: SelectableUser; selection: UserSelection }) {
  if (user.id === selection.currentUserId) return null;
  return (
    <Button size="sm" variant="outline" className="text-destructive hover:text-destructive" data-testid={`user-delete-${user.id}`} onClick={() => selection.requestDelete([user])}>
      <Trash2 />
      Delete
    </Button>
  );
}

/** Appears when at least one user is ticked. `all` = every selectable user on the page, for the cross-role Select All. */
export function BulkDeleteBar({ selected, all, selection, onClear }: { selected: SelectableUser[]; all: SelectableUser[]; selection: UserSelection; onClear: () => void }) {
  const selectable = all.filter((u) => u.id !== selection.currentUserId);
  const everything = selectable.length > 0 && selectable.every((u) => selection.isSelected(u.id));
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/40 px-4 py-3" data-testid="users-bulk-bar">
      <div className="text-sm">
        <span className="font-semibold">{selected.length}</span> selected
        <span className="text-muted-foreground"> · across all roles on this page</span>
      </div>
      <div className="flex gap-2">
        <Button size="sm" variant="outline" data-testid="users-select-all-everyone" onClick={() => selection.setMany(selectable, !everything)}>
          {everything ? "Unselect all" : `Select all (${selectable.length})`}
        </Button>
        <Button size="sm" variant="outline" onClick={onClear}>
          Clear
        </Button>
        <Button size="sm" variant="destructive" data-testid="users-delete-selected" disabled={selected.length === 0} onClick={() => selection.requestDelete(selected)}>
          <Trash2 />
          Delete selected ({selected.length})
        </Button>
      </div>
    </div>
  );
}

/** Confirmation for one or many users. Lists exactly who will be deleted; after the call it reports deleted and refused users separately. */
export function DeleteUsersDialog({ users, onClose, onDeleted }: { users: SelectableUser[] | null; onClose: () => void; onDeleted: (ids: string[]) => void }) {
  const mutation = useDeleteUsersMutation();
  const [result, setResult] = useState<DeleteUsersResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = users ?? [];
  const many = list.length > 1;

  function close() {
    setResult(null);
    setError(null);
    onClose();
  }
  function confirm() {
    setError(null);
    mutation.mutate(
      list.map((u) => u.id),
      {
        onSuccess: (res) => {
          onDeleted(res.deleted.map((d) => d.id));
          if (res.refused.length === 0) {
            toast.success(res.deleted.length === 1 ? `${res.deleted[0]!.name} deleted` : `${res.deleted.length} users deleted`);
            close();
          } else {
            if (res.deleted.length > 0) toast.success(`${res.deleted.length} user${res.deleted.length === 1 ? "" : "s"} deleted`);
            else toast.error("No users were deleted");
            setResult(res);
          }
        },
        onError: (e) => {
          const message = getErrorMessage(e, "Could not delete the selected users. Nothing was deleted.");
          setError(message);
          toast.error(message);
        },
      },
    );
  }

  // After a partial result the dialog stays open to show why some users were kept.
  if (result) {
    return (
      <ConfirmActionDialog
        open
        onOpenChange={(o) => (o ? undefined : close())}
        title={result.deleted.length > 0 ? `${result.deleted.length} deleted, ${result.refused.length} not deleted` : "No users were deleted"}
        description="These users were protected and left unchanged:"
        confirmLabel="Done"
        pendingLabel="Done"
        dismissLabel="Close"
        pending={false}
        onConfirm={close}
      >
        <ul className="max-h-60 space-y-2 overflow-y-auto text-sm" data-testid="users-delete-refused">
          {result.refused.map((r) => (
            <li key={r.id} className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2">
              <span className="font-medium">{r.name ?? "Unknown user"}</span> <span className="text-muted-foreground">({roleLabel(r.role)})</span>
              <div className="text-destructive">{r.reason}</div>
            </li>
          ))}
        </ul>
      </ConfirmActionDialog>
    );
  }

  return (
    <ConfirmActionDialog
      open={users !== null}
      onOpenChange={(o) => (o ? undefined : close())}
      title={many ? `Delete ${list.length} users?` : `Delete ${list[0]?.name ?? "user"}?`}
      description={
        many
          ? `You are about to delete ${list.length} users. They will no longer be able to sign in and will disappear from the Users list. Their leads, orders, reports and history are kept.`
          : "This user will no longer be able to sign in and will disappear from the Users list. Their leads, orders, reports and history are kept."
      }
      confirmLabel={many ? `Delete ${list.length} users` : "Delete user"}
      pendingLabel="Deleting..."
      dismissLabel="Cancel"
      pending={mutation.isPending}
      destructive
      onConfirm={confirm}
    >
      <ul className="max-h-60 space-y-1 overflow-y-auto rounded-md border p-2 text-sm" data-testid="users-delete-list">
        {list.map((u) => (
          <li key={u.id} className="flex items-center justify-between gap-3 px-1 py-1">
            <span className="font-medium">{u.name}</span>
            <Badge variant="secondary">{roleLabel(u.role)}</Badge>
          </li>
        ))}
      </ul>
      {error ? <p className="text-sm text-destructive" data-testid="users-delete-error">{error}</p> : null}
    </ConfirmActionDialog>
  );
}
