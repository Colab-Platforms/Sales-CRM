"use client";

import { useState } from "react";
import { Check, ChevronDown, ChevronRight, Search, TriangleAlert } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { CustomerTemplate } from "@/lib/api-client/endpoints/customer-message.api";
import { MAX_PARAMETER_NAME_LENGTH } from "@/lib/whatsapp-template-placement";
import { cn } from "@/lib/utils";
import { invalidVariables, partitionTemplates, searchTemplates } from "./customer-message";

// The template selector of Customer Message. Only APPROVED templates reach it (the server sends no other status). Those that can be sent are in a compact, searchable drop-down; approved ones with a variable
// name over Meta's limit are listed apart, in a collapsed "Cannot send" section with nothing to click on. The server and the Meta sender still enforce the limit themselves.

export function TemplatePicker({ templates, loading, failed, value, onSelect }: { templates: CustomerTemplate[]; loading: boolean; failed: boolean; value: string; onSelect: (templateId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const { available, blocked } = partitionTemplates(templates);
  const matches = searchTemplates(available, search);
  const selected = available.find((t) => t.id === value);
  const choose = (id: string) => { onSelect(id); setOpen(false); setSearch(""); };

  if (loading) return <p className="text-sm text-muted-foreground">Loading templates…</p>;
  if (failed) return <p role="alert" className="text-sm text-destructive">Could not load the approved templates.</p>;

  return (
    <div className="space-y-2">
      {available.length === 0 ? (
        <div className="rounded-md border border-dashed p-4 text-sm" data-testid="cm-no-templates">
          <p className="font-medium">No templates can be sent yet.</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {blocked.length > 0
              ? "Your approved templates have variable names that are too long. Open “Cannot send” below to see what to change in Meta."
              : "A template appears here after Meta approves it. Create it under Message templates, submit it, then press Sync from Meta once Meta has approved it."}
          </p>
        </div>
      ) : (
        <Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setSearch(""); }}>
          <PopoverTrigger id="cm-template" data-testid="cm-template-select" className="flex h-9 w-full max-w-xl items-center justify-between gap-2 rounded-full border border-input bg-card px-3 text-left text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50">
            <span className={cn("min-w-0 truncate", !selected && "text-muted-foreground")}>{selected ? `${selected.name} · ${selected.language}` : "Choose a template"}</span>
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          </PopoverTrigger>
          <PopoverContent className="w-[min(36rem,calc(100vw-2rem))] p-2" data-testid="cm-template-popup">
            <p className="px-1 pb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Available templates ({available.length})</p>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden />
              <Input aria-label="Search available templates" className="pl-8" placeholder="Search by name, language or category" value={search} autoFocus onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (matches[0]) choose(matches[0].id); } }} />
            </div>
            <div role="listbox" aria-label="Available templates" className="mt-1.5 max-h-[min(20rem,38vh)] overflow-y-scroll overscroll-contain [scrollbar-width:thin] [scrollbar-color:var(--muted-foreground)_transparent]">
              {matches.length === 0 ? <p className="p-2 text-xs text-muted-foreground" data-testid="cm-template-no-match">No available template matches &quot;{search}&quot;.</p> : null}
              {matches.map((t) => (
                <button key={t.id} type="button" role="option" aria-selected={t.id === value} onClick={() => choose(t.id)} data-testid="cm-template-option" className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none">
                  <Check className={cn("size-4 shrink-0", t.id === value ? "text-primary" : "invisible")} aria-hidden />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{t.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{t.language}{t.category ? ` · ${t.category}` : ""} · {t.fields.length} field{t.fields.length === 1 ? "" : "s"}</span>
                </button>
              ))}
            </div>
            <p className="border-t px-1 pt-1.5 text-[11px] text-muted-foreground" data-testid="cm-template-count" aria-live="polite">
              {matches.length === available.length ? `All ${available.length} available template${available.length === 1 ? "" : "s"} listed` : `${matches.length} of ${available.length} available templates match`}{matches.length > 6 ? " - scroll to see them all" : ""}
            </p>
          </PopoverContent>
        </Popover>
      )}

      {blocked.length > 0 ? <CannotSend templates={blocked} /> : null}
    </div>
  );
}

function CannotSend({ templates }: { templates: CustomerTemplate[] }) {
  const [open, setOpen] = useState(false); // collapsed until asked for
  const [search, setSearch] = useState("");
  const shown = searchTemplates(templates, search);
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <section className="max-w-xl rounded-md border" data-testid="cm-cannot-send">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls="cm-cannot-send-list" className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium" data-testid="cm-cannot-send-toggle">
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <TriangleAlert className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        Cannot send ({templates.length})
      </button>
      {open ? (
        <div id="cm-cannot-send-list" className="space-y-2 border-t px-3 py-2">
          <p className="text-xs text-muted-foreground">These templates are approved but cannot be sent from here: a variable name is longer than Meta&apos;s {MAX_PARAMETER_NAME_LENGTH}-character limit, a placeholder could not be filled in, or a header or button needs something this screen cannot supply. Change the template <strong>in Meta</strong>, get it approved again, then press <strong>Sync from Meta</strong> here. The CRM does not rename or change anything itself.</p>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden />
            <Input aria-label="Search templates that cannot be sent" className="pl-8" placeholder="Search by name, language or category" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          {shown.length !== templates.length ? <p className="text-[11px] text-muted-foreground">{shown.length} of {templates.length} match</p> : null}
          <ul className="max-h-48 space-y-2 overflow-y-auto">
            {shown.map((t) => {
              const invalid = invalidVariables(t);
              const unsupported = t.unsupportedPlaceholders ?? [];
              const structural = t.structureProblems ?? [];
              return (
                <li key={t.id} className="rounded-md bg-muted/40 p-2 text-xs" data-testid="cm-blocked-template">
                  <p><span className="font-mono font-medium">{t.name}</span> <span className="text-muted-foreground">· {t.language}</span></p>
                  {invalid.length > 0 ? (
                    <ul className="mt-1 space-y-0.5">
                      {invalid.map((v) => <li key={v.name} data-testid="cm-invalid-variable"><span className="font-mono">{v.name}</span>: {v.length} characters (limit {MAX_PARAMETER_NAME_LENGTH})</li>)}
                    </ul>
                  ) : null}
                  {unsupported.length > 0 ? <p className="mt-1" data-testid="cm-unsupported">Cannot be filled in: <span className="font-mono">{unsupported.map((p) => `{{${p}}}`).join(", ")}</span>. Use named variables (letters, numbers and underscores, starting with a letter).</p> : null}
                  {structural.length > 0 ? <ul className="mt-1 space-y-0.5">{structural.map((reason) => <li key={reason} data-testid="cm-structure-problem">{reason}</li>)}</ul> : null}
                  {invalid.length === 0 && unsupported.length === 0 && structural.length === 0 ? <p className="mt-1">{t.sendProblem}</p> : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
