"use client";

import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/useAuth";
import { BulkDeleteBar, DeleteUsersDialog, HeaderCheckbox, RowCheckbox, RowDeleteButton, type SelectableUser, type UserSelection } from "@/components/users/user-delete";
import { toast } from "sonner";
import { KeyRound, Pencil, ShieldCheck, UserPlus, Users } from "lucide-react";
import { ManageAccessModalContent } from "@/components/users/manage-access-dialog";
import { accessSectionsQueryOptions, adminsQueryOptions, adminSalespersonsQueryOptions, hrQueryOptions, managersQueryOptions } from "@/lib/api-client/queries/admin.queries";
import {
  useCreateAdminMutation,
  useUpdateAdminMutation,
  useCreateHrMutation,
  useCreateManagerMutation,
  useCreateSalespersonMutation,
  useDeactivateManagerMutation,
  useResetAdminPasswordMutation,
  useResetHrPasswordMutation,
  useResetManagerPasswordMutation,
  useResetSalespersonPasswordMutation,
  useUpdateManagerMutation,
  useUpdateSalespersonMutation,
} from "@/lib/api-client/mutations/admin.mutations";
import { getErrorMessage } from "@/lib/api-client/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { NativeSelect } from "@/components/ui/native-select";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import type { AdminUser, HrUser, ManagerUser, SalespersonUser, UpdateAdminPayload } from "@/lib/api-client/types/admin.types";

interface AccountFieldErrors {
  name?: string;
  username?: string;
  password?: string;
  reportingManagerId?: string;
}

const USERNAME_PATTERN = /^[a-z0-9._-]{3,50}$/i;

// Client-side mirror of the backend's zod rules, so obvious mistakes (short
// password, malformed username) show up instantly under the offending field
// instead of round-tripping to the server and landing in a generic banner
// that gives no clue which field was wrong.
function validateAccountFields(
  fields: { name: string; username: string; password: string; reportingManagerId?: string },
  opts: { requireReportingManager: boolean },
): AccountFieldErrors {
  const errors: AccountFieldErrors = {};
  if (fields.name.trim().length < 2) errors.name = "Name must be at least 2 characters.";
  if (!USERNAME_PATTERN.test(fields.username.trim())) errors.username = "Use 3-50 letters, numbers, dots, underscores or hyphens.";
  if (fields.password.length < 6) errors.password = "Password must be at least 6 characters.";
  if (opts.requireReportingManager && !fields.reportingManagerId) {
    errors.reportingManagerId = "Select a reporting manager.";
  }
  return errors;
}

function CreateManagerModalContent({ onDone }: { onDone: () => void }) {
  const createManager = useCreateManagerMutation();
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [phone, setPhone] = useState("");
  const [fieldErrors, setFieldErrors] = useState<AccountFieldErrors>({});

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const errors = validateAccountFields({ name, username, password }, { requireReportingManager: false });
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    createManager.mutate(
      { name, username, password, phone },
      {
        onSuccess: () => {
          toast.success("Manager added successfully.");
          onDone();
        },
      },
    );
  }

  return (
    <DialogContent className="sm:max-w-[460px]">
      <DialogHeader>
        <DialogTitle>Add New Manager</DialogTitle>
        <DialogDescription>
          Create a new manager account. They will be granted permissions to oversee sales teams and reps.
        </DialogDescription>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="create-name">Full Name</Label>
          <Input
            id="create-name"
            placeholder="e.g. Sarah Connor"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setFieldErrors((prev) => ({ ...prev, name: undefined }));
            }}
            required
            autoFocus
          />
          {fieldErrors.name ? <p className="text-xs text-destructive">{fieldErrors.name}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-username">Username</Label>
          <Input
            id="create-username"
            type="text"
            placeholder="sarah.connor_avatar"
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              setFieldErrors((prev) => ({ ...prev, username: undefined }));
            }}
            required
          />
          {fieldErrors.username ? <p className="text-xs text-destructive">{fieldErrors.username}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-password">Password</Label>
          <PasswordInput
            id="create-password"
            placeholder="Enter a secure password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setFieldErrors((prev) => ({ ...prev, password: undefined }));
            }}
            required
            autoComplete="new-password"
          />
          {fieldErrors.password ? <p className="text-xs text-destructive">{fieldErrors.password}</p> : null}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor="create-phone">Phone Number</Label>
          </div>
          <Input
            id="create-phone"
            type="tel"
            required
            placeholder="+1 (555) 000-0000"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>

        {createManager.error ? (
          <div className="sketch-outline border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            {getErrorMessage(createManager.error, "Failed to create manager.")}
          </div>
        ) : null}

        <DialogFooter className="gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            onClick={onDone}
            disabled={createManager.isPending}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={createManager.isPending}>
            {createManager.isPending ? "Adding Manager..." : "Add Manager"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function CreateHrModalContent({ onDone }: { onDone: () => void }) {
  const createHr = useCreateHrMutation();
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [phone, setPhone] = useState("");
  const [fieldErrors, setFieldErrors] = useState<AccountFieldErrors>({});

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const errors = validateAccountFields({ name, username, password }, { requireReportingManager: false });
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    createHr.mutate(
      { name, username, password, phone },
      {
        onSuccess: () => {
          toast.success("HR user added successfully.");
          onDone();
        },
      },
    );
  }

  return (
    <DialogContent className="sm:max-w-[460px]">
      <DialogHeader>
        <DialogTitle>Add HR User</DialogTitle>
        <DialogDescription>
          Create an HR account. HR can create/edit/deactivate teams and salespersons, but nothing else.
        </DialogDescription>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="create-hr-name">Full Name</Label>
          <Input
            id="create-hr-name"
            placeholder="e.g. Priya Sharma"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setFieldErrors((prev) => ({ ...prev, name: undefined }));
            }}
            required
            autoFocus
          />
          {fieldErrors.name ? <p className="text-xs text-destructive">{fieldErrors.name}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-hr-username">Username</Label>
          <Input
            id="create-hr-username"
            type="text"
            placeholder="priya.sharma_avatar"
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              setFieldErrors((prev) => ({ ...prev, username: undefined }));
            }}
            required
          />
          {fieldErrors.username ? <p className="text-xs text-destructive">{fieldErrors.username}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-hr-password">Password</Label>
          <PasswordInput
            id="create-hr-password"
            placeholder="Enter a secure password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setFieldErrors((prev) => ({ ...prev, password: undefined }));
            }}
            required
            autoComplete="new-password"
          />
          {fieldErrors.password ? <p className="text-xs text-destructive">{fieldErrors.password}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-hr-phone">Phone Number</Label>
          <Input
            id="create-hr-phone"
            type="tel"
            required
            placeholder="+1 (555) 000-0000"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>

        {createHr.error ? (
          <div className="sketch-outline border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            {getErrorMessage(createHr.error, "Failed to create HR user.")}
          </div>
        ) : null}

        <DialogFooter className="gap-2 pt-2">
          <Button type="button" variant="outline" onClick={onDone} disabled={createHr.isPending}>
            Cancel
          </Button>
          <Button type="submit" disabled={createHr.isPending}>
            {createHr.isPending ? "Adding HR User..." : "Add HR User"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function CreateAdminModalContent({ onDone }: { onDone: () => void }) {
  const createAdmin = useCreateAdminMutation();
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [phone, setPhone] = useState("");
  const [fieldErrors, setFieldErrors] = useState<AccountFieldErrors & { email?: string; phone?: string }>({});

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const errors: AccountFieldErrors & { email?: string; phone?: string } = validateAccountFields(
      { name, username, password },
      { requireReportingManager: false },
    );
    if (!EMAIL_PATTERN.test(email.trim())) errors.email = "Enter a valid email address.";
    if (phone.trim().length < 7) errors.phone = "Enter a valid phone number.";
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    createAdmin.mutate(
      { name: name.trim(), username: username.trim(), email: email.trim(), password, phone: phone.trim() },
      {
        onSuccess: () => {
          toast.success("Admin added successfully.");
          onDone();
        },
      },
    );
  }

  const clear = (key: "name" | "username" | "email" | "password" | "phone") =>
    setFieldErrors((prev) => ({ ...prev, [key]: undefined }));

  return (
    <DialogContent className="sm:max-w-[460px]">
      <DialogHeader>
        <DialogTitle>Add Admin</DialogTitle>
        <DialogDescription>
          Create an admin account. Admins have full access to manage users, teams and settings. Share the username and
          password with them so they can sign in.
        </DialogDescription>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="create-admin-name">Full Name</Label>
          <Input
            id="create-admin-name"
            placeholder="e.g. Asha Rao"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              clear("name");
            }}
            required
            autoFocus
          />
          {fieldErrors.name ? <p className="text-xs text-destructive">{fieldErrors.name}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-admin-username">Username (used to log in)</Label>
          <Input
            id="create-admin-username"
            type="text"
            placeholder="asha.rao_avatar"
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              clear("username");
            }}
            required
          />
          {fieldErrors.username ? <p className="text-xs text-destructive">{fieldErrors.username}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-admin-email">Email</Label>
          <Input
            id="create-admin-email"
            type="email"
            placeholder="asha@example.com"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              clear("email");
            }}
            required
          />
          {fieldErrors.email ? <p className="text-xs text-destructive">{fieldErrors.email}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-admin-phone">Mobile Number</Label>
          <Input
            id="create-admin-phone"
            type="tel"
            required
            placeholder="+91 98765 43210"
            value={phone}
            onChange={(e) => {
              setPhone(e.target.value);
              clear("phone");
            }}
          />
          {fieldErrors.phone ? <p className="text-xs text-destructive">{fieldErrors.phone}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-admin-password">Password</Label>
          <PasswordInput
            id="create-admin-password"
            placeholder="Enter a secure password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              clear("password");
            }}
            required
            autoComplete="new-password"
          />
          {fieldErrors.password ? <p className="text-xs text-destructive">{fieldErrors.password}</p> : null}
        </div>

        {createAdmin.error ? (
          <div className="sketch-outline border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            {getErrorMessage(createAdmin.error, "Failed to create admin.")}
          </div>
        ) : null}

        <DialogFooter className="gap-2 pt-2">
          <Button type="button" variant="outline" onClick={onDone} disabled={createAdmin.isPending}>
            Cancel
          </Button>
          <Button type="submit" disabled={createAdmin.isPending}>
            {createAdmin.isPending ? "Adding Admin..." : "Add Admin"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function EditAdminModalContent({ admin, isSelf, onDone }: { admin: AdminUser; isSelf: boolean; onDone: () => void }) {
  const updateAdmin = useUpdateAdminMutation();
  const [name, setName] = useState(admin.name);
  const [username, setUsername] = useState(admin.username);
  const [email, setEmail] = useState(admin.email ?? "");
  const [phone, setPhone] = useState(admin.phone ?? "");
  const [status, setStatus] = useState<"ACTIVE" | "INACTIVE">(admin.status === "ACTIVE" ? "ACTIVE" : "INACTIVE");

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    // only what changed is sent, so nothing else on the account can be touched
    const payload: UpdateAdminPayload = {};
    if (name.trim() !== admin.name) payload.name = name.trim();
    if (username.trim().toLowerCase() !== admin.username) payload.username = username.trim();
    if (email.trim().toLowerCase() !== (admin.email ?? "")) payload.email = email.trim();
    if (phone.trim() !== (admin.phone ?? "")) payload.phone = phone.trim();
    if (status !== (admin.status === "ACTIVE" ? "ACTIVE" : "INACTIVE")) payload.status = status;
    if (Object.keys(payload).length === 0) {
      toast.info("No changes to save.");
      onDone();
      return;
    }
    updateAdmin.mutate(
      { id: admin.id, payload },
      {
        onSuccess: () => {
          toast.success("Admin updated successfully.");
          onDone();
        },
      },
    );
  }

  return (
    <DialogContent className="sm:max-w-[440px]">
      <DialogHeader>
        <DialogTitle>Edit Admin</DialogTitle>
        <DialogDescription>Update the details of {admin.name}. Their password is changed separately with Change Password.</DialogDescription>
      </DialogHeader>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor={`edit-admin-name-${admin.id}`}>Name</Label>
          <Input id={`edit-admin-name-${admin.id}`} value={name} onChange={(e) => setName(e.target.value)} required minLength={2} maxLength={150} autoFocus />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`edit-admin-username-${admin.id}`}>Username</Label>
          <Input id={`edit-admin-username-${admin.id}`} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" required minLength={3} maxLength={50} pattern="[A-Za-z0-9._\-]+" />
          <p className="text-xs text-muted-foreground">Letters, numbers, dots, underscores and hyphens. This is what the admin signs in with.</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`edit-admin-email-${admin.id}`}>Email</Label>
          <Input id={`edit-admin-email-${admin.id}`} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" required maxLength={255} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`edit-admin-phone-${admin.id}`}>Phone number</Label>
          <Input id={`edit-admin-phone-${admin.id}`} value={phone} onChange={(e) => setPhone(e.target.value)} required minLength={7} maxLength={20} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`edit-admin-status-${admin.id}`}>Account status</Label>
          <NativeSelect id={`edit-admin-status-${admin.id}`} value={status} onChange={(e) => setStatus(e.target.value as "ACTIVE" | "INACTIVE")} disabled={isSelf}>
            <option value="ACTIVE">Active</option>
            <option value="INACTIVE">Inactive</option>
          </NativeSelect>
          {isSelf ? <p className="text-xs text-muted-foreground">You cannot deactivate your own account.</p> : null}
        </div>
        {updateAdmin.error ? (
          <div className="sketch-outline border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{getErrorMessage(updateAdmin.error, "Failed to update admin.")}</div>
        ) : null}
        <DialogFooter className="pt-2">
          <Button type="button" variant="outline" onClick={onDone} disabled={updateAdmin.isPending}>
            Cancel
          </Button>
          <Button type="submit" disabled={updateAdmin.isPending}>
            {updateAdmin.isPending ? "Saving..." : "Save Changes"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function AdminRow({ admin, selection }: { admin: AdminUser; selection: UserSelection }) {
  const isActive = admin.status === "ACTIVE";
  const currentUserId = useAuth().user?.id;
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [isPasswordDialogOpen, setIsPasswordDialogOpen] = useState(false);
  const resetAdminPassword = useResetAdminPasswordMutation();

  return (
    <>
      <TableRow>
        <TableCell className="w-10 pl-5">
          <RowCheckbox user={admin} selection={selection} />
        </TableCell>
        <TableCell className="font-semibold">{admin.name}</TableCell>
        <TableCell className="text-muted-foreground">{admin.username}</TableCell>
        <TableCell>{admin.email ?? "—"}</TableCell>
        <TableCell>{admin.phone ?? "—"}</TableCell>
        <TableCell>
          <Badge variant={isActive ? "default" : "secondary"}>{isActive ? "Active" : "Inactive"}</Badge>
        </TableCell>
        <TableCell className="pr-5 text-right">
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setIsEditDialogOpen(true)}>
              <Pencil />
              Edit
            </Button>
            <Button size="sm" variant="outline" onClick={() => setIsPasswordDialogOpen(true)}>
              <KeyRound />
              Change Password
            </Button>
            <RowDeleteButton user={admin} selection={selection} />
          </div>
        </TableCell>
      </TableRow>

      <Dialog open={isEditDialogOpen} onOpenChange={setIsEditDialogOpen}>
        {isEditDialogOpen ? <EditAdminModalContent admin={admin} isSelf={admin.id === currentUserId} onDone={() => setIsEditDialogOpen(false)} /> : null}
      </Dialog>

      <Dialog open={isPasswordDialogOpen} onOpenChange={setIsPasswordDialogOpen}>
        {isPasswordDialogOpen ? (
          <ChangePasswordModalContent
            title="Change Password"
            description={`Set a new password for ${admin.name}.`}
            isPending={resetAdminPassword.isPending}
            error={resetAdminPassword.error}
            onSubmit={(password, onSuccess) =>
              resetAdminPassword.mutate(
                { id: admin.id, payload: { password } },
                {
                  onSuccess: () => {
                    toast.success("Admin password updated successfully.");
                    onSuccess();
                  },
                },
              )
            }
            onDone={() => setIsPasswordDialogOpen(false)}
          />
        ) : null}
      </Dialog>
    </>
  );
}

function HrRow({ hr, selection }: { hr: HrUser; selection: UserSelection }) {
  const isActive = hr.status === "ACTIVE";
  const [isPasswordDialogOpen, setIsPasswordDialogOpen] = useState(false);
  const resetHrPassword = useResetHrPasswordMutation();

  return (
    <>
      <TableRow>
        <TableCell className="w-10 pl-5">
          <RowCheckbox user={hr} selection={selection} />
        </TableCell>
        <TableCell className="font-semibold">{hr.name}</TableCell>
        <TableCell className="text-muted-foreground">{hr.username}</TableCell>
        <TableCell>{hr.phone ?? "—"}</TableCell>
        <TableCell>
          <Badge variant={isActive ? "default" : "secondary"}>{isActive ? "Active" : "Inactive"}</Badge>
        </TableCell>
        <TableCell className="pr-5 text-right">
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setIsPasswordDialogOpen(true)}>
              <KeyRound />
              Change Password
            </Button>
            <RowDeleteButton user={hr} selection={selection} />
          </div>
        </TableCell>
      </TableRow>

      <Dialog open={isPasswordDialogOpen} onOpenChange={setIsPasswordDialogOpen}>
        {isPasswordDialogOpen ? (
          <ChangePasswordModalContent
            title="Change Password"
            description={`Set a new password for ${hr.name}.`}
            isPending={resetHrPassword.isPending}
            error={resetHrPassword.error}
            onSubmit={(password, onSuccess) =>
              resetHrPassword.mutate(
                { id: hr.id, payload: { password } },
                {
                  onSuccess: () => {
                    toast.success("HR password updated successfully.");
                    onSuccess();
                  },
                },
              )
            }
            onDone={() => setIsPasswordDialogOpen(false)}
          />
        ) : null}
      </Dialog>
    </>
  );
}

function CreateSalespersonModalContent({ managers, onDone }: { managers: ManagerUser[]; onDone: () => void }) {
  const createSalesperson = useCreateSalespersonMutation();
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [phone, setPhone] = useState("");
  const [reportingManagerId, setReportingManagerId] = useState("");
  const [fieldErrors, setFieldErrors] = useState<AccountFieldErrors>({});

  const activeManagers = managers.filter((m) => m.status === "ACTIVE");

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const errors = validateAccountFields(
      { name, username, password, reportingManagerId },
      { requireReportingManager: true },
    );
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    createSalesperson.mutate(
      { name, username, password, phone, reportingManagerId },
      {
        onSuccess: () => {
          toast.success("Salesperson added successfully.");
          onDone();
        },
      },
    );
  }

  return (
    <DialogContent className="sm:max-w-[460px]">
      <DialogHeader>
        <DialogTitle>Add New Salesperson</DialogTitle>
        <DialogDescription>
          Create a salesperson account and assign the manager they&apos;ll report to. Only that manager will be able
          to see and add them to a team.
        </DialogDescription>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="create-sp-name">Full Name</Label>
          <Input
            id="create-sp-name"
            placeholder="e.g. John Doe"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setFieldErrors((prev) => ({ ...prev, name: undefined }));
            }}
            required
            autoFocus
          />
          {fieldErrors.name ? <p className="text-xs text-destructive">{fieldErrors.name}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-sp-username">Username</Label>
          <Input
            id="create-sp-username"
            type="text"
            placeholder="john.doe@company.com"
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              setFieldErrors((prev) => ({ ...prev, username: undefined }));
            }}
            required
          />
          {fieldErrors.username ? <p className="text-xs text-destructive">{fieldErrors.username}</p> : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-sp-password">Password</Label>
          <PasswordInput
            id="create-sp-password"
            placeholder="Enter a secure password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setFieldErrors((prev) => ({ ...prev, password: undefined }));
            }}
            required
            autoComplete="new-password"
          />
          {fieldErrors.password ? (
            <p className="text-xs text-destructive">{fieldErrors.password}</p>
          ) : (
            <p className="text-xs text-muted-foreground">At least 6 characters.</p>
          )}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor="create-sp-phone">Phone Number</Label>
          </div>
          <Input
            id="create-sp-phone"
            type="tel"
            required
            placeholder="+1 (555) 000-0000"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="create-sp-manager">Reporting Manager</Label>
          <NativeSelect
            id="create-sp-manager"
            value={reportingManagerId}
            onChange={(e) => {
              setReportingManagerId(e.target.value);
              setFieldErrors((prev) => ({ ...prev, reportingManagerId: undefined }));
            }}
            required
          >
            <option value="" disabled>
              Select a manager
            </option>
            {activeManagers.map((manager) => (
              <option key={manager.id} value={manager.id}>
                {manager.name} ({manager.username})
              </option>
            ))}
          </NativeSelect>
          {fieldErrors.reportingManagerId ? (
            <p className="text-xs text-destructive">{fieldErrors.reportingManagerId}</p>
          ) : activeManagers.length === 0 ? (
            <p className="text-xs text-muted-foreground">Add an active manager first.</p>
          ) : null}
        </div>

        {createSalesperson.error ? (
          <div className="sketch-outline border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            {getErrorMessage(createSalesperson.error, "Failed to create salesperson.")}
          </div>
        ) : null}

        <DialogFooter className="gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            onClick={onDone}
            disabled={createSalesperson.isPending}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={createSalesperson.isPending || !reportingManagerId}>
            {createSalesperson.isPending ? "Adding Salesperson..." : "Add Salesperson"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

interface PasswordFieldErrors {
  password?: string;
  confirmPassword?: string;
}

function ChangePasswordModalContent({
  title,
  description,
  isPending,
  error,
  onSubmit,
  onDone,
}: {
  title: string;
  description: string;
  isPending: boolean;
  error: unknown;
  onSubmit: (password: string, onSuccess: () => void) => void;
  onDone: () => void;
}) {
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<PasswordFieldErrors>({});

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const errors: PasswordFieldErrors = {};
    if (password.length < 6) errors.password = "Password must be at least 6 characters.";
    if (password !== confirmPassword) errors.confirmPassword = "Passwords do not match.";
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    onSubmit(password, onDone);
  }

  return (
    <DialogContent className="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="change-password-new">New Password</Label>
          <PasswordInput
            id="change-password-new"
            placeholder="Enter a new password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setFieldErrors((prev) => ({ ...prev, password: undefined }));
            }}
            required
            autoFocus
            autoComplete="new-password"
          />
          {fieldErrors.password ? (
            <p className="text-xs text-destructive">{fieldErrors.password}</p>
          ) : (
            <p className="text-xs text-muted-foreground">At least 6 characters.</p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="change-password-confirm">Confirm Password</Label>
          <PasswordInput
            id="change-password-confirm"
            placeholder="Re-enter the new password"
            value={confirmPassword}
            onChange={(e) => {
              setConfirmPassword(e.target.value);
              setFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
            }}
            required
            autoComplete="new-password"
          />
          {fieldErrors.confirmPassword ? <p className="text-xs text-destructive">{fieldErrors.confirmPassword}</p> : null}
        </div>

        {error ? (
          <div className="sketch-outline border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            {getErrorMessage(error, "Failed to update password.")}
          </div>
        ) : null}

        <DialogFooter className="gap-2 pt-2">
          <Button type="button" variant="outline" onClick={onDone} disabled={isPending}>
            Cancel
          </Button>
          <Button type="submit" disabled={isPending}>
            {isPending ? "Updating..." : "Update Password"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function EditSalespersonModalContent({
  salesperson,
  managers,
  onDone,
}: {
  salesperson: SalespersonUser;
  managers: ManagerUser[];
  onDone: () => void;
}) {
  const updateSalesperson = useUpdateSalespersonMutation();
  const [name, setName] = useState(salesperson.name);
  const [username, setUsername] = useState(salesperson.username);
  const [phone, setPhone] = useState(salesperson.phone ?? "");
  const [reportingManagerId, setReportingManagerId] = useState(salesperson.reportingManager?.id ?? "");
  const [nameError, setNameError] = useState<string | undefined>();

  const activeManagers = managers.filter(
    (m) => m.status === "ACTIVE" || m.id === salesperson.reportingManager?.id,
  );

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (name.trim().length < 2) {
      setNameError("Name must be at least 2 characters.");
      return;
    }
    if (!reportingManagerId) return;

    updateSalesperson.mutate(
      { id: salesperson.id, payload: { name, phone: phone || undefined, reportingManagerId, ...(username.trim().toLowerCase() !== salesperson.username ? { username: username.trim() } : {}) } },
      {
        onSuccess: () => {
          toast.success("Salesperson updated successfully.");
          onDone();
        },
      },
    );
  }

  return (
    <DialogContent className="sm:max-w-[440px]">
      <DialogHeader>
        <DialogTitle>Edit Salesperson</DialogTitle>
        <DialogDescription>Update profile information and reporting manager for {salesperson.name}.</DialogDescription>
      </DialogHeader>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor={`edit-sp-name-${salesperson.id}`}>Name</Label>
          <Input
            id={`edit-sp-name-${salesperson.id}`}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameError(undefined);
            }}
            required
            autoFocus
          />
          {nameError ? <p className="text-xs text-destructive">{nameError}</p> : null}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`edit-sp-username-${salesperson.id}`}>Username</Label>
          <Input
            id={`edit-sp-username-${salesperson.id}`}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="off"
            required
            minLength={3}
            maxLength={50}
            pattern="[A-Za-z0-9._\-]+"
          />
          <p className="text-xs text-muted-foreground">Letters, numbers, dots, underscores and hyphens. This is what the user signs in with; their password is not changed.</p>
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor={`edit-sp-phone-${salesperson.id}`}>Phone</Label>
            <span className="text-xs text-muted-foreground">Optional</span>
          </div>
          <Input
            id={`edit-sp-phone-${salesperson.id}`}
            value={phone}
            placeholder="+1 (555) 000-0000"
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`edit-sp-manager-${salesperson.id}`}>Reporting Manager</Label>
          <NativeSelect
            id={`edit-sp-manager-${salesperson.id}`}
            value={reportingManagerId}
            onChange={(e) => setReportingManagerId(e.target.value)}
            required
          >
            <option value="" disabled>
              Select a manager
            </option>
            {activeManagers.map((manager) => (
              <option key={manager.id} value={manager.id}>
                {manager.name} ({manager.username})
              </option>
            ))}
          </NativeSelect>
          {reportingManagerId !== (salesperson.reportingManager?.id ?? "") ? (
            <p className="text-xs text-muted-foreground">
              Reassigning removes this salesperson from their current manager&apos;s team.
            </p>
          ) : null}
        </div>
        {updateSalesperson.error ? (
          <div className="sketch-outline border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            {getErrorMessage(updateSalesperson.error, "Failed to update salesperson.")}
          </div>
        ) : null}
        <DialogFooter className="pt-2">
          <Button type="button" variant="outline" onClick={onDone} disabled={updateSalesperson.isPending}>
            Cancel
          </Button>
          <Button type="submit" disabled={updateSalesperson.isPending || !reportingManagerId}>
            {updateSalesperson.isPending ? "Saving..." : "Save Changes"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function SalespersonRow({ salesperson, managers, selection }: { salesperson: SalespersonUser; managers: ManagerUser[]; selection: UserSelection }) {
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [isPasswordDialogOpen, setIsPasswordDialogOpen] = useState(false);
  const [isAccessDialogOpen, setIsAccessDialogOpen] = useState(false);
  const updateSalesperson = useUpdateSalespersonMutation();
  const resetSalespersonPassword = useResetSalespersonPasswordMutation();
  const isActive = salesperson.status === "ACTIVE";
  const extraAccess = salesperson.sectionAccess ?? [];
  const { data: accessCatalog } = useQuery(accessSectionsQueryOptions());
  const accessLabel = (key: string) => accessCatalog?.find((a) => a.key === key)?.label ?? key;

  return (
    <>
      <TableRow>
        <TableCell className="w-10 pl-5">
          <RowCheckbox user={salesperson} selection={selection} />
        </TableCell>
        <TableCell className="font-semibold">{salesperson.name}</TableCell>
        <TableCell className="text-muted-foreground">{salesperson.username}</TableCell>
        <TableCell>{salesperson.phone ?? "—"}</TableCell>
        <TableCell>{salesperson.reportingManager?.name ?? "—"}</TableCell>
        <TableCell>
          <Badge variant={isActive ? "default" : "secondary"}>{isActive ? "Active" : "Inactive"}</Badge>
        </TableCell>
        <TableCell data-testid={`extra-access-${salesperson.id}`}>
          {extraAccess.length === 0 ? (
            <span className="text-muted-foreground">—</span>
          ) : (
            <div className="flex max-w-56 flex-wrap gap-1">
              {extraAccess.map((key) => (
                <Badge key={key} variant="secondary" className="text-[0.7rem]">
                  {accessLabel(key)}
                </Badge>
              ))}
            </div>
          )}
        </TableCell>
        <TableCell className="pr-5 text-right">
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setIsEditDialogOpen(true)}>
              Edit
            </Button>
            <Button size="sm" variant="outline" onClick={() => setIsAccessDialogOpen(true)}>
              <ShieldCheck />
              Manage Access
            </Button>
            <Button size="sm" variant="outline" onClick={() => setIsPasswordDialogOpen(true)}>
              <KeyRound />
              Change Password
            </Button>
            {isActive ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={updateSalesperson.isPending}
                onClick={() =>
                  updateSalesperson.mutate(
                    { id: salesperson.id, payload: { status: "INACTIVE" } },
                    { onSuccess: () => toast.success(`${salesperson.name} deactivated`) },
                  )
                }
              >
                {updateSalesperson.isPending ? "Deactivating..." : "Deactivate"}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={updateSalesperson.isPending}
                onClick={() =>
                  updateSalesperson.mutate(
                    { id: salesperson.id, payload: { status: "ACTIVE" } },
                    { onSuccess: () => toast.success(`${salesperson.name} reactivated`) },
                  )
                }
              >
                {updateSalesperson.isPending ? "Reactivating..." : "Reactivate"}
              </Button>
            )}
            <RowDeleteButton user={salesperson} selection={selection} />
          </div>
        </TableCell>
      </TableRow>

      <Dialog open={isEditDialogOpen} onOpenChange={setIsEditDialogOpen}>
        {isEditDialogOpen ? (
          <EditSalespersonModalContent
            salesperson={salesperson}
            managers={managers}
            onDone={() => setIsEditDialogOpen(false)}
          />
        ) : null}
      </Dialog>

      <Dialog open={isAccessDialogOpen} onOpenChange={setIsAccessDialogOpen}>
        {isAccessDialogOpen ? <ManageAccessModalContent salesperson={salesperson} onDone={() => setIsAccessDialogOpen(false)} /> : null}
      </Dialog>

      <Dialog open={isPasswordDialogOpen} onOpenChange={setIsPasswordDialogOpen}>
        {isPasswordDialogOpen ? (
          <ChangePasswordModalContent
            title="Change Password"
            description={`Set a new password for ${salesperson.name}.`}
            isPending={resetSalespersonPassword.isPending}
            error={resetSalespersonPassword.error}
            onSubmit={(password, onSuccess) =>
              resetSalespersonPassword.mutate(
                { id: salesperson.id, payload: { password } },
                {
                  onSuccess: () => {
                    toast.success("Salesperson password updated successfully.");
                    onSuccess();
                  },
                },
              )
            }
            onDone={() => setIsPasswordDialogOpen(false)}
          />
        ) : null}
      </Dialog>
    </>
  );
}

function EditManagerModalContent({
  manager,
  onDone,
}: {
  manager: ManagerUser;
  onDone: () => void;
}) {
  const updateManager = useUpdateManagerMutation();
  const [name, setName] = useState(manager.name);
  const [username, setUsername] = useState(manager.username);
  const [phone, setPhone] = useState(manager.phone ?? "");

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    updateManager.mutate(
      { id: manager.id, payload: { name, phone: phone || undefined, ...(username.trim().toLowerCase() !== manager.username ? { username: username.trim() } : {}) } },
      {
        onSuccess: () => {
          toast.success("Manager updated successfully");
          onDone();
        },
      },
    );
  }

  return (
    <DialogContent className="sm:max-w-[440px]">
      <DialogHeader>
        <DialogTitle>Edit Manager</DialogTitle>
        <DialogDescription>
          Update profile information for {manager.name}.
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor={`edit-name-${manager.id}`}>Name</Label>
          <Input
            id={`edit-name-${manager.id}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            autoFocus
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`edit-username-${manager.id}`}>Username</Label>
          <Input
            id={`edit-username-${manager.id}`}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="off"
            required
            minLength={3}
            maxLength={50}
            pattern="[A-Za-z0-9._\-]+"
          />
          <p className="text-xs text-muted-foreground">Letters, numbers, dots, underscores and hyphens. This is what the user signs in with; their password is not changed.</p>
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor={`edit-phone-${manager.id}`}>Phone</Label>
            <span className="text-xs text-muted-foreground">Optional</span>
          </div>
          <Input
            id={`edit-phone-${manager.id}`}
            value={phone}
            placeholder="+1 (555) 000-0000"
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>
        {updateManager.error ? (
          <div className="sketch-outline border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
            {getErrorMessage(updateManager.error, "Failed to update manager.")}
          </div>
        ) : null}
        <DialogFooter className="pt-2">
          <Button
            type="button"
            variant="outline"
            onClick={onDone}
            disabled={updateManager.isPending}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={updateManager.isPending}>
            {updateManager.isPending ? "Saving..." : "Save Changes"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function ManagerRow({ manager, selection }: { manager: ManagerUser; selection: UserSelection }) {
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [isPasswordDialogOpen, setIsPasswordDialogOpen] = useState(false);
  const deactivateManager = useDeactivateManagerMutation();
  const updateManager = useUpdateManagerMutation();
  const resetManagerPassword = useResetManagerPasswordMutation();

  const isActive = manager.status === "ACTIVE";

  return (
    <>
      <TableRow>
        <TableCell className="w-10 pl-5">
          <RowCheckbox user={manager} selection={selection} />
        </TableCell>
        <TableCell className="font-semibold">{manager.name}</TableCell>
        <TableCell className="text-muted-foreground">{manager.username}</TableCell>
        <TableCell>{manager.phone ?? "—"}</TableCell>
        <TableCell>
          <Badge variant={isActive ? "default" : "secondary"}>
            {isActive ? "Active" : "Inactive"}
          </Badge>
        </TableCell>
        <TableCell className="pr-5 text-right">
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setIsEditDialogOpen(true)}>
              Edit
            </Button>
            <Button size="sm" variant="outline" onClick={() => setIsPasswordDialogOpen(true)}>
              <KeyRound />
              Change Password
            </Button>
            {isActive ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={deactivateManager.isPending}
                onClick={() =>
                  deactivateManager.mutate(manager.id, {
                    onSuccess: () => toast.success(`${manager.name} deactivated`),
                  })
                }
              >
                {deactivateManager.isPending ? "Deactivating..." : "Deactivate"}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={updateManager.isPending}
                onClick={() =>
                  updateManager.mutate(
                    { id: manager.id, payload: { status: "ACTIVE" } },
                    {
                      onSuccess: () => toast.success(`${manager.name} reactivated`),
                    },
                  )
                }
              >
                {updateManager.isPending ? "Reactivating..." : "Reactivate"}
              </Button>
            )}
            <RowDeleteButton user={manager} selection={selection} />
          </div>
        </TableCell>
      </TableRow>

      <Dialog open={isEditDialogOpen} onOpenChange={setIsEditDialogOpen}>
        {isEditDialogOpen ? (
          <EditManagerModalContent
            manager={manager}
            onDone={() => setIsEditDialogOpen(false)}
          />
        ) : null}
      </Dialog>

      <Dialog open={isPasswordDialogOpen} onOpenChange={setIsPasswordDialogOpen}>
        {isPasswordDialogOpen ? (
          <ChangePasswordModalContent
            title="Change Password"
            description={`Set a new password for ${manager.name}.`}
            isPending={resetManagerPassword.isPending}
            error={resetManagerPassword.error}
            onSubmit={(password, onSuccess) =>
              resetManagerPassword.mutate(
                { id: manager.id, payload: { password } },
                {
                  onSuccess: () => {
                    toast.success("Manager password updated successfully.");
                    onSuccess();
                  },
                },
              )
            }
            onDone={() => setIsPasswordDialogOpen(false)}
          />
        ) : null}
      </Dialog>
    </>
  );
}

export default function UsersPage() {
  const { data: managers, isPending, error } = useQuery(managersQueryOptions());
  const { data: salespersons, isPending: isSalespersonsPending, error: salespersonsError } = useQuery(
    adminSalespersonsQueryOptions(),
  );
  const { data: hrUsers, isPending: isHrPending, error: hrError } = useQuery(hrQueryOptions());
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [isAddSalespersonOpen, setIsAddSalespersonOpen] = useState(false);
  const [isAddHrOpen, setIsAddHrOpen] = useState(false);
  const [isAddAdminOpen, setIsAddAdminOpen] = useState(false);
  const { data: admins, isPending: isAdminsPending, error: adminsError } = useQuery(adminsQueryOptions());

  // Delete selection, shared by all four tables (any role). Only users still present in a loaded list count, so a stale id can never be deleted.
  const currentUserId = useAuth().user?.id;
  const [picked, setPicked] = useState<Record<string, SelectableUser>>({});
  const [pendingDelete, setPendingDelete] = useState<SelectableUser[] | null>(null);
  const managersForSelect: SelectableUser[] = managers ?? [];
  const adminsForSelect: SelectableUser[] = admins ?? [];
  const hrUsersForSelect: SelectableUser[] = hrUsers ?? [];
  const salespersonsForSelect: SelectableUser[] = salespersons ?? [];
  const allUsers = [...managersForSelect, ...adminsForSelect, ...hrUsersForSelect, ...salespersonsForSelect];
  const selected = allUsers.filter((u) => picked[u.id] && u.id !== currentUserId).map((u) => ({ id: u.id, name: u.name, role: u.role }));
  const selection: UserSelection = {
    currentUserId,
    isSelected: (id) => Boolean(picked[id]),
    toggle: (u) => setPicked((p) => { const n = { ...p }; if (n[u.id]) delete n[u.id]; else n[u.id] = { id: u.id, name: u.name, role: u.role }; return n; }),
    setMany: (users, on) => setPicked((p) => { const n = { ...p }; for (const u of users) { if (on) n[u.id] = { id: u.id, name: u.name, role: u.role }; else delete n[u.id]; } return n; }),
    requestDelete: (users) => setPendingDelete(users.map((u) => ({ id: u.id, name: u.name, role: u.role }))),
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Users"
        description="Manage manager, HR, and salesperson accounts. Salespersons are visible only to the manager they report to."
        actions={
          <>
            <Button variant="outline" onClick={() => setIsAddSalespersonOpen(true)}>
              <UserPlus />
              Add Salesperson
            </Button>
            <Button variant="outline" onClick={() => setIsAddHrOpen(true)}>
              <UserPlus />
              Add HR
            </Button>
            <Button variant="outline" onClick={() => setIsAddAdminOpen(true)}>
              <UserPlus />
              Add Admin
            </Button>
            <Button onClick={() => setIsAddOpen(true)}>
              <UserPlus />
              Add Manager
            </Button>
          </>
        }
      />

      {selected.length > 0 ? <BulkDeleteBar selected={selected} all={allUsers} selection={selection} onClear={() => setPicked({})} /> : null}
      <DeleteUsersDialog
        users={pendingDelete}
        onClose={() => setPendingDelete(null)}
        onDeleted={(ids) => setPicked((p) => { const n = { ...p }; for (const id of ids) delete n[id]; return n; })}
      />

      {/* Add Admin Dialog */}
      <Dialog open={isAddAdminOpen} onOpenChange={setIsAddAdminOpen}>
        {isAddAdminOpen ? <CreateAdminModalContent onDone={() => setIsAddAdminOpen(false)} /> : null}
      </Dialog>

      {/* Add Manager Dialog */}
      <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
        {isAddOpen ? (
          <CreateManagerModalContent onDone={() => setIsAddOpen(false)} />
        ) : null}
      </Dialog>

      {/* Add HR Dialog */}
      <Dialog open={isAddHrOpen} onOpenChange={setIsAddHrOpen}>
        {isAddHrOpen ? <CreateHrModalContent onDone={() => setIsAddHrOpen(false)} /> : null}
      </Dialog>

      {/* Add Salesperson Dialog */}
      <Dialog open={isAddSalespersonOpen} onOpenChange={setIsAddSalespersonOpen}>
        {isAddSalespersonOpen ? (
          <CreateSalespersonModalContent managers={managers ?? []} onDone={() => setIsAddSalespersonOpen(false)} />
        ) : null}
      </Dialog>

      {/* Managers Table Card */}
      <Card>
        <CardHeader>
          <CardTitle>All Managers</CardTitle>
          <CardDescription>
            {managers
              ? `${managers.length} manager${managers.length === 1 ? "" : "s"} listed`
              : "Loading managers..."}
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          {isPending ? (
            <div className="space-y-3 px-5">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : error ? (
            <div className="sketch-outline mx-5 border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
              {getErrorMessage(error, "Failed to load managers.")}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <HeaderCheckbox users={managersForSelect} selection={selection} label="Managers" />
                  <TableHead>Name</TableHead>
                  <TableHead>Username</TableHead>
                  <TableHead>Phone</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="pr-5 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {managers && managers.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="py-14 text-center">
                      <div className="flex flex-col items-center justify-center gap-2">
                        <Users className="size-9 text-muted-foreground/40" />
                        <p className="font-heading text-lg font-bold">No managers yet</p>
                        <p className="font-hand text-base text-muted-foreground">
                          Get started by adding your first manager to the platform.
                        </p>
                        <Button className="mt-3" onClick={() => setIsAddOpen(true)}>
                          <UserPlus />
                          Add Manager
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  managers?.map((manager) => <ManagerRow key={manager.id} manager={manager} selection={selection} />)
                )}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Admins Table Card */}
      <Card>
        <CardHeader>
          <CardTitle>All Admins</CardTitle>
          <CardDescription>
            {admins ? `${admins.length} admin${admins.length === 1 ? "" : "s"} listed` : "Loading admins..."}
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          {isAdminsPending ? (
            <div className="space-y-3 px-5">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : adminsError ? (
            <div className="sketch-outline mx-5 border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
              {getErrorMessage(adminsError, "Failed to load admins.")}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <HeaderCheckbox users={adminsForSelect} selection={selection} label="Admins" />
                  <TableHead>Name</TableHead>
                  <TableHead>Username</TableHead>
                  <TableHead>Email</TableHead>
                  <TableHead>Phone</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="pr-5 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>{admins?.map((admin) => <AdminRow key={admin.id} admin={admin} selection={selection} />)}</TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* HR Table Card */}
      <Card>
        <CardHeader>
          <CardTitle>All HR</CardTitle>
          <CardDescription>
            {hrUsers ? `${hrUsers.length} HR user${hrUsers.length === 1 ? "" : "s"} listed` : "Loading HR users..."}
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          {isHrPending ? (
            <div className="space-y-3 px-5">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : hrError ? (
            <div className="sketch-outline mx-5 border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
              {getErrorMessage(hrError, "Failed to load HR users.")}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <HeaderCheckbox users={hrUsersForSelect} selection={selection} label="HR" />
                  <TableHead>Name</TableHead>
                  <TableHead>Username</TableHead>
                  <TableHead>Phone</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="pr-5 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {hrUsers && hrUsers.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="py-14 text-center">
                      <div className="flex flex-col items-center justify-center gap-2">
                        <Users className="size-9 text-muted-foreground/40" />
                        <p className="font-heading text-lg font-bold">No HR users yet</p>
                        <p className="font-hand text-base text-muted-foreground">
                          Add an HR user to manage teams and salespersons.
                        </p>
                        <Button className="mt-3" onClick={() => setIsAddHrOpen(true)}>
                          <UserPlus />
                          Add HR
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  hrUsers?.map((hr) => <HrRow key={hr.id} hr={hr} selection={selection} />)
                )}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Salespersons Table Card */}
      <Card>
        <CardHeader>
          <CardTitle>All Salespersons</CardTitle>
          <CardDescription>
            {salespersons
              ? `${salespersons.length} salesperson${salespersons.length === 1 ? "" : "s"} listed`
              : "Loading salespersons..."}
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          {isSalespersonsPending ? (
            <div className="space-y-3 px-5">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : salespersonsError ? (
            <div className="sketch-outline mx-5 border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
              {getErrorMessage(salespersonsError, "Failed to load salespersons.")}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <HeaderCheckbox users={salespersonsForSelect} selection={selection} label="Salespersons" />
                  <TableHead>Name</TableHead>
                  <TableHead>Username</TableHead>
                  <TableHead>Phone</TableHead>
                  <TableHead>Reporting Manager</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Extra Access</TableHead>
                  <TableHead className="pr-5 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {salespersons && salespersons.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="py-14 text-center">
                      <div className="flex flex-col items-center justify-center gap-2">
                        <Users className="size-9 text-muted-foreground/40" />
                        <p className="font-heading text-lg font-bold">No salespersons yet</p>
                        <p className="font-hand text-base text-muted-foreground">
                          Add a salesperson and assign the manager they&apos;ll report to.
                        </p>
                        <Button className="mt-3" onClick={() => setIsAddSalespersonOpen(true)}>
                          <UserPlus />
                          Add Salesperson
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  salespersons?.map((salesperson) => (
                    <SalespersonRow key={salesperson.id} salesperson={salesperson} managers={managers ?? []} selection={selection} />
                  ))
                )}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
