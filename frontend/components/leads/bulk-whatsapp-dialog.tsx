"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CircleAlert, MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { TemplatePicker } from "@/components/whatsapp/template-picker";
import { getErrorMessage } from "@/lib/api-client/client";
import { useLeadBulkCancelMutation, useLeadBulkCreateMutation, useLeadBulkPreviewMutation } from "@/lib/api-client/mutations/whatsapp-lead-bulk.mutations";
import { isJobActive, leadBulkJobQueryOptions, leadBulkRecipientsQueryOptions } from "@/lib/api-client/queries/whatsapp-lead-bulk.queries";
import { whatsappTemplateListQueryOptions } from "@/lib/api-client/queries/whatsapp-templates.queries";
import type { LeadBulkPreview, LeadBulkProgress, LeadBulkRecipientClass, LeadBulkSelection } from "@/lib/api-client/types/whatsapp-lead-bulk.types";
import { useIsAiAdoption } from "@/lib/workspace";

const PREVIEW_DEBOUNCE_MS = 400;

/** What a recipient Meta refused with error 131049 is called everywhere in the UI. */
export const MARKETING_LIMIT_LABEL = "Not delivered – Meta marketing limit";

export const CLASS_LABELS: Record<LeadBulkRecipientClass, string> = {
  READY: "Ready",
  MISSING_VARIABLE: "Missing information",
  INVALID_PHONE: "No valid phone number",
  OPTED_OUT: "Opted out of WhatsApp",
  CUSTOMER_DEACTIVATED: "Deactivated",
  DUPLICATE_PHONE: "Duplicate phone number",
  RECENTLY_SENT: "Sent this template in the last 24 hours",
  MARKETING_LIMITED: "Not delivered – Meta marketing limit (held back for 24 hours)",
};

/** The numbers shown while and after a job runs. "Submitted" means Meta accepted the message - it is NOT the same as delivered; delivered and read come from Meta's later status updates. */
export function progressLines(c: LeadBulkProgress["counts"]): { label: string; value: number; hint: string }[] {
  return [
    { label: "Total", value: c.total, hint: "Leads in this send" },
    { label: "Pending", value: c.pending, hint: "Not sent yet" },
    { label: "Submitted to Meta", value: c.submitted, hint: "Accepted by Meta; delivery not confirmed yet" },
    { label: "Delivered", value: c.delivered, hint: "Confirmed delivered by WhatsApp" },
    { label: "Read", value: c.read, hint: "Opened by the recipient" },
    { label: "Failed", value: c.failed, hint: "Rejected, or reported failed by Meta" },
    ...(c.marketingLimited ? [{ label: MARKETING_LIMIT_LABEL, value: c.marketingLimited, hint: "Meta declined these marketing messages (error 131049); each is held back for 24 hours and not retried" }] : []),
    { label: "Skipped", value: c.skipped, hint: "Not sent (see reasons)" },
  ];
}

export const processedShare = (c: LeadBulkProgress["counts"]): number => (c.total === 0 ? 0 : Math.round(((c.total - c.pending) / c.total) * 100));

const STATUS_TEXT: Record<string, string> = { RUNNING: "Sending", COMPLETED: "Finished", CANCELLED: "Cancelled", FAILED: "Stopped" };

export function BulkWhatsAppDialog({
  open,
  onOpenChange,
  selection,
  selectedCount,
  onFinished,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Explicit ids, or the full All Leads filter (every lead matching it across all pages). */
  selection: Pick<LeadBulkSelection, "leadIds" | "filter">;
  /** What the page shows as selected - the server refuses if its own count differs. */
  selectedCount: number;
  onFinished?: () => void;
}) {
  const isAi = useIsAiAdoption();
  const [templateId, setTemplateId] = useState("");
  const [manualValues, setManualValues] = useState<Record<string, string>>({});
  const [fallbackValues, setFallbackValues] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [failedView, setFailedView] = useState<"FAILED" | "SKIPPED">("FAILED");
  // One key per confirmation attempt: a double click or a retried request returns the same job instead of sending twice.
  const keyRef = useRef<string>("");

  const preview = useLeadBulkPreviewMutation();
  const create = useLeadBulkCreateMutation();
  const cancel = useLeadBulkCancelMutation();

  const templates = useQuery({ ...whatsappTemplateListQueryOptions({ page: 1, pageSize: 100, status: "APPROVED", provider: "META" }), enabled: open });
  // Only APPROVED Meta templates are ever offered; the server checks again.
  const approved = useMemo(() => (templates.data?.items ?? []).filter((t) => t.status === "APPROVED" && t.provider === "META"), [templates.data]);
  const template = approved.find((t) => t.id === templateId) ?? null;

  const job = useQuery({ ...leadBulkJobQueryOptions(jobId), enabled: Boolean(jobId) });
  const progress = job.data;
  const active = isJobActive(progress?.status);
  const recipients = useQuery({ ...leadBulkRecipientsQueryOptions(jobId, { page: 1, status: failedView }, active), enabled: Boolean(jobId) && Boolean(progress) && (progress!.counts.failed > 0 || progress!.counts.skipped > 0) });

  function reset() {
    setTemplateId("");
    setManualValues({});
    setFallbackValues({});
    setConfirming(false);
    setJobId(null);
    keyRef.current = "";
    preview.reset();
    create.reset();
  }

  function handleOpenChange(next: boolean) {
    if (!next) {
      if (active) toast.info("The bulk send keeps running in the background.");
      if (jobId) onFinished?.();
      reset();
    }
    onOpenChange(next);
  }

  // Live review: every change of template / values re-checks every selected lead on the server (debounced).
  const previewMutate = preview.mutate;
  const hasSelection = Boolean(selection.leadIds?.length || selection.filter);
  useEffect(() => {
    if (!open || !templateId || !hasSelection || jobId) return;
    const timer = setTimeout(() => {
      previewMutate(
        { ...selection, expectedTotal: selectedCount, templateId, manualValues, fallbackValues },
        { onError: (error) => toast.error(getErrorMessage(error, "Could not review the selected leads.")) },
      );
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, templateId, JSON.stringify(manualValues), JSON.stringify(fallbackValues), JSON.stringify(selection), selectedCount, jobId]);

  const review: LeadBulkPreview | undefined = preview.data && preview.data.template.id === templateId ? preview.data : undefined;
  const ready = review?.summary.READY ?? 0;
  const blocked = !review || review.requiredManual.length > 0 || ready === 0 || preview.isPending;
  const crmVariables = (template?.variables ?? []).filter((v) => !(review?.requiredManual ?? []).includes(v));
  const needsFallback = (review?.summary.MISSING_VARIABLE ?? 0) > 0;

  function send() {
    if (!keyRef.current) keyRef.current = crypto.randomUUID();
    create.mutate(
      { ...selection, expectedTotal: selectedCount, templateId, manualValues, fallbackValues, idempotencyKey: keyRef.current },
      {
        onSuccess: (started) => setJobId(started.id),
        onError: (error) => {
          toast.error(getErrorMessage(error, "Could not start the bulk send. Nothing was sent."));
          setConfirming(false);
        },
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MessageCircle className="size-4" />
            Send WhatsApp Template
          </DialogTitle>
          <DialogDescription>
            <span data-testid="bulk-wa-count">{selectedCount.toLocaleString("en-IN")}</span> lead{selectedCount === 1 ? "" : "s"} selected{selection.filter ? " (every lead matching the current filters, across all pages)" : ""}
          </DialogDescription>
        </DialogHeader>

        {jobId ? (
          <ProgressPanel
            progress={progress}
            loading={job.isPending}
            error={job.isError ? getErrorMessage(job.error, "Could not read the progress.") : null}
            failedView={failedView}
            onFailedView={setFailedView}
            rows={recipients.data?.items ?? []}
            canCancel={active}
            cancelling={cancel.isPending}
            onCancel={() => cancel.mutate(jobId, { onError: (e) => toast.error(getErrorMessage(e, "Could not cancel.")) })}
          />
        ) : confirming && review ? (
          <div className="grid gap-3 py-2" data-testid="bulk-wa-confirm">
            <p className="text-sm">
              You are about to send <strong>{review.template.name}</strong> to <strong>{ready.toLocaleString("en-IN")}</strong> {isAi ? "lead" : "distributor"}{ready === 1 ? "" : "s"} on WhatsApp.
            </p>
            {review.samples[0] ? <MessageBubble title={`Example for ${review.samples[0].name}`} body={review.samples[0].body} /> : null}
            <p className="text-xs text-muted-foreground">
              {Object.values(review.summary).reduce((a, b) => a + b, 0) - ready} lead(s) will be skipped and listed afterwards. Messages go out at a safe pace (about 10 a second). Closing this window does not stop the send; you can cancel it here while it runs.
            </p>
          </div>
        ) : (
          <div className="grid gap-4 py-2">
            <div className="grid gap-1.5">
              <label className="text-sm font-medium">Approved template</label>
              {templates.isPending ? (
                <p className="text-sm text-muted-foreground">Loading templates…</p>
              ) : approved.length === 0 ? (
                <p className="text-sm text-muted-foreground">No approved Meta templates are available. Only templates approved by Meta can be sent.</p>
              ) : (
                <TemplatePicker
                  templates={approved}
                  value={templateId}
                  onChange={(id) => {
                    setTemplateId(id);
                    setManualValues({});
                    setFallbackValues({});
                    preview.reset();
                  }}
                />
              )}
            </div>

            {template ? (
              <div className="grid gap-2 rounded-lg border p-3 text-sm" data-testid="bulk-wa-template">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{template.name}</span>
                  <Badge variant="secondary">{template.language}</Badge>
                  {template.category ? <Badge variant="outline">{template.category}</Badge> : null}
                </div>
                <pre className="font-sans text-xs whitespace-pre-wrap text-muted-foreground">{template.body}</pre>
                {template.variables.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    Variables: {template.variables.map((v) => `{{${v}}}`).join(", ")}
                  </p>
                ) : null}
              </div>
            ) : null}

            {review && review.requiredManual.length > 0 ? (
              <div className="grid gap-2.5">
                <label className="text-sm font-medium">Values to fill in (same for every lead)</label>
                {review.requiredManual.map((name) => (
                  <div key={name} className="grid gap-1">
                    <span className="font-mono text-xs text-muted-foreground">{`{{${name}}}`}</span>
                    <Input value={manualValues[name] ?? ""} placeholder={`Enter a value for ${name}`} onChange={(e) => setManualValues((p) => ({ ...p, [name]: e.target.value }))} />
                  </div>
                ))}
              </div>
            ) : null}

            {preview.isPending && templateId ? <p className="text-sm text-muted-foreground">Checking every selected lead…</p> : null}

            {review && review.requiredManual.length === 0 ? (
              <>
                <div className="grid grid-cols-3 gap-2 text-center text-sm" data-testid="bulk-wa-summary">
                  <div className="rounded-lg border p-2">
                    <p className="text-lg font-semibold tabular-nums">{review.totalMatched.toLocaleString("en-IN")}</p>
                    <p className="text-xs text-muted-foreground">Selected</p>
                  </div>
                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-2">
                    <p className="text-lg font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">{ready.toLocaleString("en-IN")}</p>
                    <p className="text-xs text-muted-foreground">Will be sent</p>
                  </div>
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-2">
                    <p className="text-lg font-semibold tabular-nums text-amber-700 dark:text-amber-400">{(review.totalMatched - ready).toLocaleString("en-IN")}</p>
                    <p className="text-xs text-muted-foreground">Skipped</p>
                  </div>
                </div>

                {review.samples.length > 0 ? (
                  <div className="grid gap-2">
                    <label className="text-sm font-medium">Preview with real lead data</label>
                    {review.samples.map((s) => (
                      <MessageBubble key={s.leadId} title={s.name} body={s.body} />
                    ))}
                  </div>
                ) : null}

                {review.totalMatched - ready > 0 ? (
                  <div className="grid gap-2" data-testid="bulk-wa-affected">
                    <label className="flex items-center gap-1.5 text-sm font-medium">
                      <CircleAlert className="size-4 text-amber-600" />
                      Leads that will not be sent
                    </label>
                    <div className="flex flex-wrap gap-1.5 text-xs">
                      {(Object.keys(review.summary) as LeadBulkRecipientClass[])
                        .filter((k) => k !== "READY" && review.summary[k] > 0)
                        .map((k) => (
                          <Badge key={k} variant="outline">
                            {CLASS_LABELS[k]}: {review.summary[k]}
                          </Badge>
                        ))}
                    </div>
                    <ul className="max-h-40 overflow-y-auto rounded-lg border text-xs">
                      {review.affected.map((a) => (
                        <li key={a.leadId} className="flex justify-between gap-3 border-b px-2 py-1 last:border-b-0">
                          <span className="truncate font-medium">{a.name || "(no name)"}</span>
                          <span className="shrink-0 text-muted-foreground">{a.reason}</span>
                        </li>
                      ))}
                      {review.affectedTruncated ? <li className="px-2 py-1 text-muted-foreground">…and more</li> : null}
                    </ul>
                    {needsFallback ? (
                      <div className="grid gap-2 rounded-lg border border-dashed p-2">
                        <p className="text-xs text-muted-foreground">Some leads have no value for a variable. They are skipped unless you give a fallback to use in its place:</p>
                        {crmVariables.map((name) => (
                          <div key={name} className="flex items-center gap-2">
                            <span className="w-40 shrink-0 font-mono text-xs text-muted-foreground">{`{{${name}}}`}</span>
                            <Input value={fallbackValues[name] ?? ""} placeholder="Fallback, e.g. Sir/Madam" onChange={(e) => setFallbackValues((p) => ({ ...p, [name]: e.target.value }))} />
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        )}

        <DialogFooter>
          {jobId ? (
            <Button onClick={() => handleOpenChange(false)}>{active ? "Close (keeps sending)" : "Done"}</Button>
          ) : confirming ? (
            <>
              <Button variant="outline" onClick={() => setConfirming(false)} disabled={create.isPending}>
                Back
              </Button>
              <Button onClick={send} disabled={create.isPending} data-testid="bulk-wa-send">
                {create.isPending ? "Starting…" : `Confirm and send to ${ready.toLocaleString("en-IN")}`}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => handleOpenChange(false)}>
                Cancel
              </Button>
              <Button onClick={() => setConfirming(true)} disabled={blocked} data-testid="bulk-wa-review">
                {ready > 0 ? `Review and send to ${ready.toLocaleString("en-IN")}` : "Review and send"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MessageBubble({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-lg border bg-muted/40 p-2.5">
      <p className="mb-1 text-[0.7rem] font-medium text-muted-foreground">{title}</p>
      <p className="text-sm whitespace-pre-wrap">{body}</p>
    </div>
  );
}

function ProgressPanel({
  progress,
  loading,
  error,
  failedView,
  onFailedView,
  rows,
  canCancel,
  cancelling,
  onCancel,
}: {
  progress: LeadBulkProgress | undefined;
  loading: boolean;
  error: string | null;
  failedView: "FAILED" | "SKIPPED";
  onFailedView: (v: "FAILED" | "SKIPPED") => void;
  rows: { leadId: string; name: string; mobile: string | null; reason: string | null; notDeliveredLabel?: string | null }[];
  canCancel: boolean;
  cancelling: boolean;
  onCancel: () => void;
}) {
  if (error) return <p role="alert" className="py-2 text-sm text-destructive">{error}</p>;
  if (loading || !progress) return <p className="py-2 text-sm text-muted-foreground">Starting…</p>;
  const share = processedShare(progress.counts);
  return (
    <div className="grid gap-3 py-2" data-testid="bulk-wa-progress">
      <div className="flex items-center justify-between text-sm">
        <span className="font-medium">{STATUS_TEXT[progress.status] ?? progress.status}</span>
        <span className="tabular-nums text-muted-foreground">{share}% processed</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={share} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full bg-primary transition-all" style={{ width: `${share}%` }} />
      </div>
      {progress.pausedUntil ? (
        <p className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-2 text-xs">
          Meta is limiting how fast we can send. The send is paused and will continue by itself at {new Date(progress.pausedUntil).toLocaleTimeString("en-IN")}. Nothing is lost.
        </p>
      ) : null}
      {progress.failureReason ? <p role="alert" className="text-xs text-destructive">{progress.failureReason}</p> : null}
      <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        {progressLines(progress.counts).map((l) => (
          <div key={l.label} className="rounded-lg border p-2" title={l.hint}>
            <dt className="text-xs text-muted-foreground">{l.label}</dt>
            <dd className="text-lg font-semibold tabular-nums">{l.value.toLocaleString("en-IN")}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">&quot;Submitted&quot; means Meta accepted the message. Delivered and Read are only counted when WhatsApp confirms them, which can take a while.</p>
      {progress.reasons.length > 0 ? (
        <div className="grid gap-1 text-xs">
          <p className="font-medium">Why some were not sent</p>
          {progress.reasons.map((r) => (
            <p key={r.reason} className="flex justify-between gap-3 text-muted-foreground">
              <span className="truncate">{r.reason}</span>
              <span className="tabular-nums">{r.count}</span>
            </p>
          ))}
        </div>
      ) : null}
      {progress.counts.failed + progress.counts.skipped > 0 ? (
        <div className="grid gap-1.5">
          <div className="flex gap-1 text-xs" role="tablist">
            {(["FAILED", "SKIPPED"] as const).map((v) => (
              <button key={v} type="button" role="tab" aria-selected={failedView === v} onClick={() => onFailedView(v)} className={`rounded-full px-3 py-1 font-medium ${failedView === v ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}>
                {v === "FAILED" ? `Failed (${progress.counts.failed})` : `Skipped (${progress.counts.skipped})`}
              </button>
            ))}
          </div>
          <ul className="max-h-40 overflow-y-auto rounded-lg border text-xs">
            {rows.map((r) => (
              <li key={r.leadId} className="flex justify-between gap-3 border-b px-2 py-1 last:border-b-0">
                <span className="truncate font-medium">{r.name || r.mobile || "(no name)"}</span>
                <span className="shrink-0 text-muted-foreground" title={r.reason ?? undefined} data-testid={r.notDeliveredLabel ? "marketing-limit-status" : undefined}>{r.notDeliveredLabel ?? r.reason ?? "—"}</span>
              </li>
            ))}
            {rows.length === 0 ? <li className="px-2 py-1 text-muted-foreground">None</li> : null}
          </ul>
        </div>
      ) : null}
      {canCancel ? (
        <Button variant="outline" size="sm" onClick={onCancel} disabled={cancelling} className="justify-self-start">
          {cancelling ? "Cancelling…" : "Cancel the rest"}
        </Button>
      ) : null}
    </div>
  );
}
