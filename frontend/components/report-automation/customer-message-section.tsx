"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { BookmarkPlus, Plus, RefreshCw, Search, Send, Trash2, UserPlus, X } from "lucide-react";
import { useAuthStore } from "@/stores/auth-store";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getErrorMessage } from "@/lib/api-client/client";
import { customerMessageApi, type CustomerMessageBatch, type CustomerTemplate, type TemplateParts } from "@/lib/api-client/endpoints/customer-message.api";
import { whatsappTemplatesApi } from "@/lib/api-client/endpoints/whatsapp-templates.api";
import { TemplateFormDialog } from "@/components/whatsapp/templates/template-form-dialog";
import { TemplateStatusBadge } from "@/components/whatsapp/templates/template-status-badge";
import { TemplatePicker } from "./customer-template-picker";
import { fetchEveryPage } from "./all-templates";
import { cn } from "@/lib/utils";
import { sendFailure, type SendFailure, asRecipient, contactFormProblem, partitionTemplates, searchTemplates, statusCounts, valuesForFields, recipientIds, toggleRecipient, type SelectedRecipient, missingFieldLabel, renderLocal, scheduleProblem, scheduleToIso, SCHEDULE_TIMEZONE_LABEL, STATUS_HELP, STATUS_LABEL, STATUS_TONE, summarize } from "./customer-message";

// CUSTOMER MESSAGE: send a manual WhatsApp template message (Meta Cloud API) to selected CRM contacts. Templates are created / submitted / synced with the existing template tools; only APPROVED ones can be
// sent. Every value is typed by hand. Statuses come from the server; DELIVERED / READ only after Meta's webhook says so.

const TRACKING_POLL_MS = 8_000;
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true }) : "-");
const newKey = () => `cm-${crypto.randomUUID()}`;

function StatusChip({ status }: { status: keyof typeof STATUS_LABEL }) {
  return <span title={STATUS_HELP[status]} className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", STATUS_TONE[status])} data-testid={`status-${status}`}>{STATUS_LABEL[status]}</span>;
}

// ------------------------------------------------------------------------------------------------ 1. templates

function TemplatesPanel() {
  const role = useAuthStore((s) => s.user?.role);
  const isAdmin = role === "ADMIN";
  const queryClient = useQueryClient();
  const [formOpen, setFormOpen] = useState(false);
  const list = useQuery({ queryKey: ["customer-message", "meta-templates"], queryFn: () => fetchEveryPage((page, pageSize) => whatsappTemplatesApi.list({ page, pageSize, provider: "META" })), refetchInterval: 60_000 });
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: ["customer-message"] }); };
  const submit = useMutation({
    mutationFn: (id: string) => whatsappTemplatesApi.submitToMeta(id),
    onSuccess: (r) => { toast.success(r.alreadySubmitted ? `Already ${r.status.toLowerCase()} with Meta.` : "Submitted to Meta. It can be sent only after Meta approves it and you press Sync."); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e, "Could not submit the template.")),
  });
  const sync = useMutation({
    mutationFn: () => whatsappTemplatesApi.sync("META", 45_000),
    onSuccess: (s) => { toast.success(`Synced with Meta: ${s.created} new, ${s.updated} updated, ${s.unchanged} unchanged.`); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e, "Could not sync with Meta.")),
  });
  const all = list.data ?? [];
  const rows = searchTemplates(statusFilter ? all.filter((t) => t.status === statusFilter) : all, search);
  return (
    <Card data-testid="cm-templates">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2">
        <CardTitle>Message templates{list.data ? <span className="ml-2 text-sm font-normal text-muted-foreground" data-testid="cm-template-total">{all.length}</span> : null}</CardTitle>
        {isAdmin ? (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => sync.mutate()} disabled={sync.isPending} data-testid="cm-sync"><RefreshCw className={cn(sync.isPending && "animate-spin")} />Sync from Meta</Button>
            <Button size="sm" onClick={() => setFormOpen(true)} data-testid="cm-new-template"><Plus />New template</Button>
          </div>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-2">
        <p className="text-xs text-muted-foreground">Only templates Meta has <strong>approved</strong> can be sent. A new template starts as a draft; submit it to Meta, then press Sync to bring in Meta&apos;s decision. Start and end the text with words, not variables - Meta rejects those.{!isAdmin ? " Creating and submitting templates is for Admins." : ""}</p>
        {list.isError ? <p role="alert" className="text-sm text-destructive">Could not load the templates.</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full max-w-xs"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" /><Input aria-label="Search message templates" className="pl-8" placeholder="Search by name, language or category" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
          <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by status">
            {[{ status: "", count: all.length }, ...statusCounts(all)].map((s) => (
              <button key={s.status || "all"} type="button" aria-pressed={statusFilter === s.status} onClick={() => setStatusFilter(s.status)} data-testid={`cm-status-filter-${s.status || "all"}`} className={cn("rounded-full border px-2.5 py-0.5 text-xs", statusFilter === s.status ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
                {s.status ? s.status.charAt(0) + s.status.slice(1).toLowerCase() : "All"} {s.count}
              </button>
            ))}
          </div>
        </div>
        {list.data ? <p className="text-[11px] text-muted-foreground" data-testid="cm-template-shown">Showing {rows.length} of {all.length}{rows.length > 5 ? " - scroll the table to see them all" : ""}</p> : null}
        <div className="max-h-80 overflow-y-auto overflow-x-auto rounded-md border [scrollbar-width:thin]">
          <Table>
            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Language</TableHead><TableHead>Category</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Variables</TableHead>{isAdmin ? <TableHead /> : null}</TableRow></TableHeader>
            <TableBody>
              {rows.length === 0 ? <TableRow><TableCell colSpan={6} className="text-center text-sm text-muted-foreground">{list.isPending ? "Loading…" : all.length === 0 ? "No Meta templates yet." : "No template matches this search and status."}</TableCell></TableRow> : null}
              {rows.map((t) => (
                <TableRow key={t.id} data-testid="cm-template-row">
                  <TableCell className="font-mono text-xs">{t.name}</TableCell>
                  <TableCell>{t.language}</TableCell>
                  <TableCell>{t.category ?? "-"}</TableCell>
                  <TableCell><TemplateStatusBadge status={t.status} provider={t.provider} /></TableCell>
                  <TableCell className="text-right tabular-nums">{t.variables.length}</TableCell>
                  {isAdmin ? <TableCell className="text-right">{t.status === "DRAFT" || t.status === "REJECTED" ? <Button size="sm" variant="outline" onClick={() => submit.mutate(t.id)} disabled={submit.isPending} data-testid="cm-submit">{t.status === "REJECTED" ? "Resubmit to Meta" : "Submit to Meta"}</Button> : null}</TableCell> : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
      {isAdmin ? <TemplateFormDialog open={formOpen} onOpenChange={(o) => { setFormOpen(o); if (!o) refresh(); }} template={undefined} /> : null}
    </Card>
  );
}

// ------------------------------------------------------------------------------------------------ 2. saved contacts

const SAVED_KEY = ["customer-message", "saved-contacts"] as const;
const useSavedContacts = (search: string) => useQuery({ queryKey: [...SAVED_KEY, search], queryFn: () => customerMessageApi.savedContacts(search), staleTime: 15_000 });

function AddContactDialog({ open, onOpenChange, onAdded }: { open: boolean; onOpenChange: (o: boolean) => void; onAdded?: (contact: { id: string; name: string; phone: string }, outcome: "CREATED" | "SAVED_EXISTING" | "SAVED_PRIVATE") => void }) {
  const queryClient = useQueryClient();
  const isManager = useAuthStore((s) => s.user?.role) === "MANAGER";
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const add = useMutation({
    mutationFn: () => customerMessageApi.addContact({ name, phone }),
    onSuccess: ({ message, result }) => {
      toast.success(result.outcome === "CREATED" ? `Contact added: ${result.contact.name} (${result.contact.phone})` : message);
      void queryClient.invalidateQueries({ queryKey: ["customer-message"] });
      onAdded?.(result.contact, result.outcome);
      setName(""); setPhone(""); onOpenChange(false);
    },
  });
  const problem = contactFormProblem(name, phone);
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) add.reset(); onOpenChange(o); }}>
      <DialogContent className="max-w-md" data-testid="cm-add-contact-dialog">
        <DialogHeader>
          <DialogTitle>Add contact</DialogTitle>
          <DialogDescription>{isManager ? "Any WhatsApp number. A number already in your team is reused; any other number is kept for you alone - no CRM record of another team is created, changed or shown." : "Saved as a CRM contact. If the number is already in the CRM, that record is saved instead - no duplicate is made."}</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (!problem && !add.isPending) add.mutate(); }}>
          <div className="space-y-1"><Label htmlFor="cm-contact-name">Name</Label><Input id="cm-contact-name" value={name} onChange={(e) => { setName(e.target.value); add.reset(); }} maxLength={100} autoFocus /></div>
          <div className="space-y-1"><Label htmlFor="cm-contact-phone">WhatsApp number</Label><Input id="cm-contact-phone" value={phone} onChange={(e) => { setPhone(e.target.value); add.reset(); }} placeholder="+919876543210" inputMode="tel" maxLength={40} /><p className="text-xs text-muted-foreground">A 10-digit number is saved as an Indian (+91) number. For other countries start with + and the country code.</p></div>
          {add.isError ? <p role="alert" className="text-sm text-destructive" data-testid="cm-contact-error">{getErrorMessage(add.error, "Could not add the contact.")}</p> : (name || phone) && problem ? <p className="text-xs text-muted-foreground">{problem}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={Boolean(problem) || add.isPending} data-testid="cm-contact-save">{add.isPending ? "Saving…" : "Add contact"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SavedContactsPanel() {
  const role = useAuthStore((s) => s.user?.role);
  const isAdmin = role === "ADMIN";
  const canAdd = isAdmin || role === "MANAGER"; // a Manager adds contacts to THEIR team; only an Admin removes from the shared list
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const saved = useSavedContacts(search);
  const removePrivate = useMutation({
    mutationFn: (id: string) => customerMessageApi.removePrivateContact(id),
    onSuccess: () => { toast.success("Removed from your saved contacts."); void queryClient.invalidateQueries({ queryKey: SAVED_KEY }); },
    onError: (e) => toast.error(getErrorMessage(e, "Could not remove the contact.")),
  });
  const remove = useMutation({
    mutationFn: (id: string) => customerMessageApi.removeContact(id),
    onSuccess: () => { toast.success("Removed from saved contacts. The CRM record is unchanged."); void queryClient.invalidateQueries({ queryKey: SAVED_KEY }); },
    onError: (e) => toast.error(getErrorMessage(e, "Could not remove the contact.")),
  });
  const data = saved.data;
  return (
    <Card data-testid="cm-saved-contacts">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2">
        <CardTitle>Saved contacts{data ? <span className="ml-2 text-sm font-normal text-muted-foreground">{data.total}</span> : null}</CardTitle>
        {canAdd ? <Button size="sm" onClick={() => setAdding(true)} data-testid="cm-add-contact"><UserPlus />Add Contact</Button> : null}
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="relative max-w-sm"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" /><Input aria-label="Search saved contacts" className="pl-8" placeholder="Search by name or phone" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        {!isAdmin ? <p className="text-xs text-muted-foreground">You see the saved contacts within your team. A contact you add joins your team; an Admin removes saved contacts.</p> : null}
        {saved.isError ? <p role="alert" className="text-sm text-destructive">{getErrorMessage(saved.error, "Could not load saved contacts.")}</p> : null}
        <div className="max-h-72 overflow-auto rounded-md border">
          <Table>
            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>WhatsApp number</TableHead><TableHead>From</TableHead>{isAdmin || (data?.privateContacts?.length ?? 0) > 0 ? <TableHead /> : null}</TableRow></TableHeader>
            <TableBody>
              {data && data.contacts.length === 0 && data.reportRecipients.length === 0 && (data.privateContacts?.length ?? 0) === 0 ? <TableRow><TableCell colSpan={4} className="text-center text-sm text-muted-foreground">{search ? "No saved contacts match." : "No saved contacts yet."}</TableCell></TableRow> : null}
              {saved.isPending ? <TableRow><TableCell colSpan={4} className="text-center text-sm text-muted-foreground">Loading…</TableCell></TableRow> : null}
              {(data?.contacts ?? []).map((c) => (
                <TableRow key={c.id} data-testid="cm-saved-row">
                  <TableCell className="text-sm">{c.name}</TableCell><TableCell className="font-mono text-xs">{c.phone}</TableCell><TableCell className="text-xs text-muted-foreground">CRM contact</TableCell>
                  {isAdmin ? <TableCell className="text-right"><Button size="sm" variant="ghost" aria-label={`Remove ${c.name} from saved contacts`} onClick={() => { if (window.confirm(`Remove ${c.name} from saved contacts? The CRM record stays.`)) remove.mutate(c.id); }} disabled={remove.isPending}><Trash2 /></Button></TableCell> : null}
                </TableRow>
              ))}
              {(data?.privateContacts ?? []).map((c) => (
                <TableRow key={c.id} data-testid="cm-private-row">
                  <TableCell className="text-sm">{c.name}</TableCell><TableCell className="font-mono text-xs">{c.phone}</TableCell><TableCell className="text-xs text-muted-foreground">Your private contact</TableCell>
                  <TableCell className="text-right"><Button size="sm" variant="ghost" aria-label={`Remove ${c.name} from your saved contacts`} onClick={() => { if (window.confirm(`Remove ${c.name} from your saved contacts?`)) removePrivate.mutate(c.id); }} disabled={removePrivate.isPending}><Trash2 /></Button></TableCell>
                </TableRow>
              ))}
              {(data?.reportRecipients ?? []).map((r) => (
                <TableRow key={r.id} data-testid="cm-report-row">
                  <TableCell className="text-sm">{r.name}</TableCell><TableCell className="font-mono text-xs">{r.phone}</TableCell><TableCell className="text-xs text-muted-foreground">Daily report list{r.dailyReportEnabled ? "" : " (report off)"}</TableCell>
                  {isAdmin ? <TableCell className="text-right text-xs text-muted-foreground">Edit in Daily report</TableCell> : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        {data?.truncated ? <p className="text-xs text-muted-foreground">Showing the newest {data.contacts.length} of {data.total}. Search to find others.</p> : null}
      </CardContent>
      {canAdd ? <AddContactDialog open={adding} onOpenChange={setAdding} /> : null}
    </Card>
  );
}

// ------------------------------------------------------------------------------------------------ 3. compose and send

function RecipientPicker({ selected, onChange }: { selected: SelectedRecipient[]; onChange: (next: SelectedRecipient[]) => void }) {
  const role = useAuthStore((s) => s.user?.role);
  const canSave = role === "ADMIN" || role === "MANAGER";
  const [adding, setAdding] = useState(false);
  const queryClient = useQueryClient();
  const [source, setSource] = useState<"saved" | "previous" | "crm">("saved");
  const [search, setSearch] = useState("");
  const saved = useSavedContacts(source === "saved" ? search : "");
  const previous = useQuery({ queryKey: ["customer-message", "previous-contacts", search], queryFn: () => customerMessageApi.previousContacts(search), staleTime: 15_000, enabled: source === "previous" });
  const crm = useQuery({ queryKey: ["customer-message", "contacts", search], queryFn: () => customerMessageApi.contacts(search), staleTime: 15_000, enabled: source === "crm" });
  const save = useMutation({
    mutationFn: (leadId: string) => customerMessageApi.saveExistingContact(leadId),
    onSuccess: (r) => { toast.success(r.alreadySaved ? `${r.contact.name} is already a saved contact.` : `${r.contact.name} saved. No new record was created.`); void queryClient.invalidateQueries({ queryKey: SAVED_KEY }); },
    onError: (e) => toast.error(getErrorMessage(e, "Could not save the contact.")),
  });
  const phones = new Set(selected.map((s) => s.phone));
  const savedIds = new Set((saved.data?.contacts ?? []).map((c) => c.id));
  const rows: SelectedRecipient[] = source === "crm" ? (crm.data ?? []).map((c) => asRecipient("lead", c)) : source === "previous" ? (previous.data ?? []).map((c) => asRecipient("lead", c)) : [...(saved.data?.contacts ?? []).map((c) => asRecipient("lead", c)), ...(saved.data?.privateContacts ?? []).map((c) => asRecipient("contact", c)), ...(saved.data?.reportRecipients ?? []).map((r) => asRecipient("report", r))];
  const loading = source === "crm" ? crm.isPending : source === "previous" ? previous.isPending : saved.isPending;
  const selectAll = () => onChange(rows.reduce((acc, r) => (acc.some((s) => s.phone === r.phone) ? acc : [...acc, r]), selected));
  return (
    <div className="grid gap-3 md:grid-cols-2" data-testid="cm-recipients">
      <div className="space-y-2">
        <div role="tablist" aria-label="Contact source" className="inline-flex rounded-md border p-0.5">
          {([["saved", "Saved contacts"], ["previous", "Previously messaged"], ["crm", "All CRM contacts"]] as const).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={source === id} onClick={() => setSource(id)} data-testid={`cm-source-${id}`} className={cn("rounded px-3 py-1 text-xs font-medium", source === id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>{label}</button>
          ))}
        </div>
        {canSave ? <Button type="button" size="sm" variant="outline" className="ml-2 align-top" onClick={() => setAdding(true)} data-testid="cm-recipients-add-contact"><UserPlus />Add Contact</Button> : null}
        <Label htmlFor="cm-contact-search" className="sr-only">Find contacts</Label>
        <div className="relative"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" /><Input id="cm-contact-search" className="pl-8" placeholder="Name or phone" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <div className="max-h-56 space-y-1 overflow-auto rounded-md border p-1">
          {loading ? <p className="p-2 text-xs text-muted-foreground">Loading…</p> : null}
          {!loading && rows.length === 0 ? <p className="p-2 text-xs text-muted-foreground">{source === "crm" ? "No contacts with a WhatsApp number match." : source === "previous" ? "Nobody in your team has been messaged yet." : search ? "No saved contacts match." : "No saved contacts yet."}</p> : null}
          {rows.map((c) => (
            <div key={c.key} className="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted/50">
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                <input type="checkbox" checked={phones.has(c.phone)} onChange={() => onChange(toggleRecipient(selected, c))} aria-label={`Select ${c.name}`} />
                <span className="min-w-0 flex-1 truncate">{c.name}{c.kind === "report" ? <span className="ml-1 text-[10px] text-muted-foreground">daily report list</span> : c.kind === "contact" ? <span className="ml-1 text-[10px] text-muted-foreground">only you</span> : null}</span><span className="font-mono text-xs text-muted-foreground">{c.phone}</span>
              </label>
              {(source === "crm" || source === "previous") && canSave && !savedIds.has(c.id) ? <button type="button" onClick={() => save.mutate(c.id)} disabled={save.isPending} aria-label={`Save ${c.name} to saved contacts`} title="Save to saved contacts" className="text-muted-foreground hover:text-foreground"><BookmarkPlus className="size-4" /></button> : null}
            </div>
          ))}
        </div>
        {source !== "crm" && rows.length > 1 ? <Button type="button" size="sm" variant="outline" onClick={selectAll} data-testid="cm-select-all-saved">Select all shown ({rows.length})</Button> : null}
      </div>
      <div className="space-y-2">
        <Label>Selected recipients ({selected.length})</Label>
        <div className="max-h-64 space-y-1 overflow-auto rounded-md border p-1" data-testid="cm-selected">
          {selected.length === 0 ? <p className="p-2 text-xs text-muted-foreground">Nobody selected yet. Tick contacts on the left; you can search again and add more.</p> : null}
          {selected.map((c) => (
            <div key={c.key} className="flex items-center gap-2 rounded px-2 py-1.5 text-sm">
              <span className="min-w-0 flex-1 truncate">{c.name}</span><span className="font-mono text-xs text-muted-foreground">{c.phone}</span>
              <button type="button" onClick={() => onChange(toggleRecipient(selected, c))} aria-label={`Remove ${c.name}`} className="text-muted-foreground hover:text-destructive"><X className="size-4" /></button>
            </div>
          ))}
        </div>
      </div>
      {canSave ? <AddContactDialog open={adding} onOpenChange={setAdding} onAdded={(c, outcome) => { setSource("saved"); setSearch(""); onChange(selected.some((x) => x.phone === c.phone) ? selected : [...selected, asRecipient(outcome === "SAVED_PRIVATE" ? "contact" : "lead", c)]); }} /> : null}
    </div>
  );
}

function ComposePanel() {
  const queryClient = useQueryClient();
  const templates = useQuery({ queryKey: ["customer-message", "approved"], queryFn: customerMessageApi.templates, refetchInterval: 60_000 });
  const [templateId, setTemplateId] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [recipients, setRecipients] = useState<SelectedRecipient[]>([]);
  const [mode, setMode] = useState<"now" | "later">("now");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [serverText, setServerText] = useState<string | null>(null);
  const [serverParts, setServerParts] = useState<TemplateParts | null>(null);
  const [key, setKey] = useState(newKey);
  // the fingerprint of the template version shown in the confirmation: "send" quotes it, so a template changed since the preview is refused by the server
  const [reviewToken, setReviewToken] = useState("");
  const [sendNotice, setSendNotice] = useState<SendFailure | null>(null);

  const template: CustomerTemplate | undefined = useMemo(() => partitionTemplates(templates.data ?? []).available.find((t) => t.id === templateId), [templates.data, templateId]);
  const fields = template?.fields ?? [];
  if (templateId && templates.data && !template) { setTemplateId(""); setValues({}); setServerText(null); setConfirmOpen(false); }
  const missing = missingFieldLabel(fields, values);
  const schedule = mode === "later" ? scheduleProblem(date, time, new Date()) : null;
  const problem = !template ? "Choose an approved template." : missing ? `Enter ${missing}.` : recipients.length === 0 ? "Select at least one recipient." : schedule;

  const reset = () => { setValues({}); setRecipients([]); setMode("now"); setDate(""); setTime(""); setServerText(null); setReviewToken(""); setSendNotice(null); setKey(newKey()); };
  const preview = useMutation({
    mutationFn: () => customerMessageApi.preview(templateId, valuesForFields(fields, values)),
    onSuccess: (p) => { if (!p.ok) { toast.error(p.errors[0] ?? "Check the values."); return; } setServerText(p.text); setServerParts(p.parts ?? null); setReviewToken(p.reviewToken); setSendNotice((n) => (n?.kind === "template-changed" ? null : n)); setConfirmOpen(true); },
    onError: (e) => toast.error(getErrorMessage(e, "Could not build the preview.")),
  });
  const send = useMutation({
    mutationFn: () => customerMessageApi.create({ templateId, values: valuesForFields(fields, values), ...recipientIds(recipients), sendAt: mode === "later" ? scheduleToIso(date, time) : null, idempotencyKey: key, reviewToken }),
    onSuccess: (b) => {
      setConfirmOpen(false);
      toast.success(b.status === "SCHEDULED" ? `Scheduled for ${fmt(b.scheduledFor)} IST.` : b.reused ? "This message was already sent." : b.status === "PROCESSING" ? "Sending has started and is still in progress. Follow it under Delivery status below - do not send it again." : "Handed to WhatsApp. Delivery updates appear below as Meta reports them.");
      void queryClient.invalidateQueries({ queryKey: ["customer-message", "batches"] });
      reset();
    },
    onError: (e) => {
      setConfirmOpen(false);
      const failure = sendFailure(e);
      const message = getErrorMessage(e, "Could not send the message.");
      setSendNotice(failure ? { ...failure, message: failure.message || message } : null);
      if (failure?.kind === "template-changed") { setServerText(null); setReviewToken(""); void queryClient.invalidateQueries({ queryKey: ["customer-message", "approved"] }); }
      // whatever happened, show what the server actually has
      void queryClient.invalidateQueries({ queryKey: ["customer-message", "batches"] });
      toast.error(message);
    },
  });
  // "an earlier send with this request reached the server": nothing more can be sent with this key, and the user must say they looked before a new message is started
  const keyUsed = sendNotice?.kind === "request-changed";
  const startNewMessage = () => { setKey(newKey()); setSendNotice(null); setServerText(null); setReviewToken(""); };

  return (
    <Card data-testid="cm-compose">
      <CardHeader className="pb-2"><CardTitle>Send a customer message</CardTitle></CardHeader>
      <CardContent className="space-y-5">
        <div className="space-y-1.5">
          <Label htmlFor="cm-template">1. Template (approved only)</Label>
          <TemplatePicker templates={templates.data ?? []} loading={templates.isPending} failed={templates.isError} value={template?.id ?? ""} onSelect={(id) => { setTemplateId(id); setValues({}); }} />
          {template ? <p className="whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-xs text-muted-foreground" data-testid="cm-template-body">{template.body}</p> : null}
        </div>

        {template ? (
          <div className="space-y-2">
            <Label>2. Values (type each one yourself - nothing is fetched or calculated)</Label>
            {fields.length === 0 ? <p className="text-xs text-muted-foreground">This template has no variables.</p> : null}
            <div className="grid gap-3 sm:grid-cols-2" data-testid="cm-fields">
              {fields.map((f) => (
                <div key={f.name} className="space-y-1">
                  <Label htmlFor={`cm-f-${f.name}`} className="text-xs">{f.position}. {f.label}</Label>
                  <Input id={`cm-f-${f.name}`} value={values[f.name] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))} maxLength={1024} data-testid={`cm-field-${f.name}`} />
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="space-y-2">
          <Label>3. Recipients</Label>
          <RecipientPicker selected={recipients} onChange={setRecipients} />
        </div>

        <div className="space-y-2">
          <Label>4. When</Label>
          <div className="flex flex-wrap items-end gap-4">
            <label className="flex items-center gap-2 text-sm"><input type="radio" name="cm-when" checked={mode === "now"} onChange={() => setMode("now")} />Send now</label>
            <label className="flex items-center gap-2 text-sm"><input type="radio" name="cm-when" checked={mode === "later"} onChange={() => setMode("later")} data-testid="cm-schedule-radio" />Schedule</label>
            {mode === "later" ? (
              <>
                <div className="space-y-1"><Label htmlFor="cm-date" className="text-xs">Date</Label><Input id="cm-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} className="w-40" /></div>
                <div className="space-y-1"><Label htmlFor="cm-time" className="text-xs">Time</Label><Input id="cm-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} className="w-32" /></div>
                <span className="pb-2 text-xs text-muted-foreground">{SCHEDULE_TIMEZONE_LABEL}</span>
              </>
            ) : null}
          </div>
          {schedule && (date || time) ? <p role="alert" className="text-xs text-destructive">{schedule}</p> : null}
        </div>

        {sendNotice ? (
          <div role="alert" className="space-y-2 rounded-md border border-amber-500/60 bg-amber-500/10 p-3 text-sm" data-testid="cm-send-notice" data-kind={sendNotice.kind}>
            <p className="font-medium">{sendNotice.title}</p>
            <p className="text-xs">{sendNotice.message}</p>
            {keyUsed ? <Button type="button" size="sm" variant="outline" onClick={startNewMessage} data-testid="cm-start-new">I checked Delivery status - start a new message</Button> : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => preview.mutate()} disabled={Boolean(problem) || preview.isPending || keyUsed} data-testid="cm-review"><Send />Preview &amp; confirm</Button>
          {problem ? <span className="text-xs text-muted-foreground" data-testid="cm-problem">{problem}</span> : null}
        </div>

        <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
          <DialogContent className="max-w-lg" data-testid="cm-confirm">
            <DialogHeader>
              <DialogTitle>{mode === "later" ? "Confirm scheduled message" : "Confirm and send"}</DialogTitle>
              <DialogDescription>{mode === "later" ? `It will be sent on ${date} at ${time} ${SCHEDULE_TIMEZONE_LABEL}.` : "It will be handed to WhatsApp as soon as you confirm."}</DialogDescription>
            </DialogHeader>
            <div className="space-y-3 text-sm">
              <div><p className="mb-1 text-xs font-medium text-muted-foreground">Message ({template?.name})</p><div className="max-h-[35vh] overflow-y-auto break-words rounded-md border bg-muted/40 p-3">{serverParts?.header ? <p className="mb-2 font-semibold" data-testid="cm-preview-header">{serverParts.header}</p> : null}<p className="whitespace-pre-wrap" data-testid="cm-preview-text">{serverText ?? (template ? renderLocal(template.body, values) : "")}</p>{serverParts?.footer ? <p className="mt-2 text-xs text-muted-foreground" data-testid="cm-preview-footer">{serverParts.footer}</p> : null}{serverParts?.buttons.length ? <div className="mt-2 flex flex-wrap gap-1" data-testid="cm-preview-buttons">{serverParts.buttons.map((label, i) => <span key={`${label}-${i}`} className="rounded-md border bg-background px-2 py-1 text-xs">{label}</span>)}</div> : null}</div></div>
              <div><p className="mb-1 text-xs font-medium text-muted-foreground">To {recipients.length} recipient{recipients.length === 1 ? "" : "s"}</p>
                <ul className="max-h-40 space-y-0.5 overflow-auto rounded-md border p-2 text-xs" data-testid="cm-confirm-recipients">{recipients.map((r) => <li key={r.key} className="flex justify-between gap-2"><span>{r.name}</span><span className="font-mono text-muted-foreground">{r.phone}</span></li>)}</ul></div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={send.isPending}>Back</Button>
              <Button onClick={() => send.mutate()} disabled={send.isPending} data-testid="cm-confirm-send">{send.isPending ? "Sending…" : mode === "later" ? "Schedule message" : "Send now"}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------------------------------------ 3. tracking

function BatchCard({ batch }: { batch: CustomerMessageBatch }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const cancel = useMutation({
    mutationFn: () => customerMessageApi.cancel(batch.id),
    onSuccess: () => { toast.success("Cancelled. Nothing will be sent."); void queryClient.invalidateQueries({ queryKey: ["customer-message", "batches"] }); },
    onError: (e) => toast.error(getErrorMessage(e, "Could not cancel.")),
  });
  const chips = summarize(batch.recipients);
  const uncertain = batch.recipients.filter((r) => r.status === "UNCERTAIN");
  return (
    <div className="rounded-lg border bg-card" data-testid="cm-batch">
      <button type="button" className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium">{batch.templateName} <span className="font-normal text-muted-foreground">· {batch.recipients.length} recipient{batch.recipients.length === 1 ? "" : "s"}</span></span>
          <span className="block text-xs text-muted-foreground">{batch.scheduledFor ? `Scheduled for ${fmt(batch.scheduledFor)}` : `Created ${fmt(batch.createdAt)}`}</span>
        </span>
        <span className="flex flex-wrap items-center gap-1">{chips.map((c) => <span key={c.status} className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium", STATUS_TONE[c.status])}>{STATUS_LABEL[c.status]} {c.count}</span>)}</span>
      </button>
      {open ? (
        <div className="space-y-2 border-t px-3 py-3">
          <p className="whitespace-pre-wrap rounded-md bg-muted/40 p-2 text-xs">{batch.previewText}</p>
          {uncertain.length > 0 ? (
            <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/30 dark:text-amber-200" data-testid="cm-uncertain-note">
              <p className="font-medium">{uncertain.length} message{uncertain.length === 1 ? "" : "s"} with an UNKNOWN outcome - not the same as failed.</p>
              <p className="mt-1">WhatsApp did not answer, so the message may already have been delivered. To avoid sending it twice it was <strong>not retried and cannot be retried from here</strong>. Check the WhatsApp Business message log (or ask the customer) for the number and time shown before contacting them again.</p>
            </div>
          ) : null}
          {batch.status === "SCHEDULED" ? <Button size="sm" variant="outline" onClick={() => { if (window.confirm("Cancel this scheduled message? Nothing will be sent.")) cancel.mutate(); }} disabled={cancel.isPending} data-testid="cm-cancel">Cancel scheduled message</Button> : null}
          <div className="overflow-auto">
            <Table>
              <TableHeader><TableRow><TableHead>Recipient</TableHead><TableHead>Status</TableHead><TableHead>Template</TableHead><TableHead>Message ID</TableHead><TableHead>Scheduled</TableHead><TableHead>Sent</TableHead><TableHead>Delivered</TableHead><TableHead>Read</TableHead><TableHead>Failure reason</TableHead></TableRow></TableHeader>
              <TableBody>
                {batch.recipients.map((r) => (
                  <TableRow key={r.id} data-testid="cm-recipient-row">
                    <TableCell><span className="block text-sm">{r.name ?? "-"}</span><span className="font-mono text-xs text-muted-foreground">{r.phone}</span></TableCell>
                    <TableCell><StatusChip status={r.status} /></TableCell>
                    <TableCell className="text-xs">{batch.templateName}</TableCell>
                    <TableCell className="max-w-40 truncate font-mono text-[11px]" title={r.providerMessageId ?? undefined}>{r.providerMessageId ?? "-"}</TableCell>
                    <TableCell className="text-xs">{fmt(batch.scheduledFor)}</TableCell>
                    <TableCell className="text-xs">{fmt(r.sentAt)}</TableCell>
                    <TableCell className="text-xs">{fmt(r.deliveredAt)}</TableCell>
                    <TableCell className="text-xs">{fmt(r.readAt)}</TableCell>
                    <TableCell className={cn("max-w-64 text-xs", r.status === "UNCERTAIN" ? "text-amber-700 dark:text-amber-300" : "text-destructive")}>{r.status === "UNCERTAIN" ? <span className="block font-medium">Attempted around {fmt(r.updatedAt)} IST</span> : null}{r.error ?? ""}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function TrackingPanel() {
  const batches = useQuery({ queryKey: ["customer-message", "batches"], queryFn: customerMessageApi.list, refetchInterval: TRACKING_POLL_MS });
  return (
    <section className="space-y-2" aria-label="Customer message delivery status" data-testid="cm-tracking">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold">Delivery status</h2>
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><span className={cn("size-1.5 rounded-full", batches.isError ? "bg-destructive" : "animate-pulse bg-emerald-500")} />{batches.isError ? "Not updating" : "Live"}</span>
      </div>
      <p className="text-xs text-muted-foreground">Sent = accepted by WhatsApp. Delivered and Read appear only when Meta reports them.</p>
      {batches.isPending ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
      {batches.data?.length === 0 ? <p className="rounded-md border p-4 text-sm text-muted-foreground">No customer messages yet.</p> : null}
      <div className="space-y-2">{(batches.data ?? []).map((b) => <BatchCard key={b.id} batch={b} />)}</div>
    </section>
  );
}

export function CustomerMessageSection() {
  const role = useAuthStore((s) => s.user?.role);
  if (role !== "ADMIN" && role !== "MANAGER") return null;
  return (
    <div className="space-y-6" data-testid="customer-message">
      <TemplatesPanel />
      <SavedContactsPanel />
      <ComposePanel />
      <TrackingPanel />
    </div>
  );
}
