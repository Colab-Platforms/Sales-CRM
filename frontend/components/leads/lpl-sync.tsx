"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Sheet, RefreshCw } from "lucide-react";
import { useSseStream } from "@/hooks/use-sse-stream";
import { leadApi } from "@/lib/api-client/endpoints/lead.api";
import { leadKeys } from "@/lib/api-client/queries/lead.queries";
import { sourceKeys } from "@/lib/api-client/queries/source.queries";
import { getErrorMessage } from "@/lib/api-client/client";
import { formatDateTime } from "@/lib/order-status";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

const statusKey = ["lpl-status"] as const;

export function LplSync() {
  const client = useQueryClient();
  const status = useQuery({ queryKey: statusKey, queryFn: leadApi.lplStatus });
  const { data } = status;
  const report = data?.report;
  function refresh() {
    void client.invalidateQueries({ queryKey: statusKey });
    void client.invalidateQueries({ queryKey: leadKeys.all });
    void client.invalidateQueries({ queryKey: sourceKeys.list() });
  }
  useSseStream("/lead/lpl/events", refresh, Boolean(data?.enabled));
  const sync = useMutation({ mutationFn: leadApi.syncLpl, onSettled: refresh });
  const error = status.error || sync.error;
  const warning = data?.error || report?.issues.length;
  return (
    <Dialog onOpenChange={open => { if (open) void status.refetch(); }}>
      <DialogTrigger render={<Button variant="outline" />}>
        <Sheet /> LPL sync
        {warning ? <span className="size-2 rounded-full bg-amber-500" aria-label="Needs attention" /> : null}
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Google Sheets · LPL</DialogTitle>
          <DialogDescription>
            {status.isPending ? "Checking connection…" : null}
            {data && !data.enabled ? "Enable LPL sync on the CRM server to start importing leads." : null}
            {data?.paused ? "This source is paused. Reactivate it in Sources to resume imports." : null}
            {data?.enabled && !data.paused && (data.live ? "Drive notifications are active." : "Drive notifications are inactive. You can still sync manually.")}
          </DialogDescription>
        </DialogHeader>
        {error || data?.error ? <p role="alert" className="text-sm text-destructive">{data?.error || getErrorMessage(error, "Could not sync LPL.")}</p> : null}
        {report && (
          <div className="space-y-3 text-sm" aria-live="polite">
            <p className="text-muted-foreground">Last import {data?.lastSync && formatDateTime(data.lastSync)}</p>
            <dl className="grid grid-cols-2 gap-2 rounded-lg border p-3 sm:grid-cols-4">
              <div><dt>New</dt><dd className="font-semibold">{report.created}</dd></div>
              <div><dt>Updated</dt><dd className="font-semibold">{report.updated ?? 0}</dd></div>
              <div><dt>Already seen</dt><dd className="font-semibold">{report.skipped}</dd></div>
              <div><dt>Check rows</dt><dd className="font-semibold">{report.issues.length}</dd></div>
            </dl>
            {report.issues.length > 0 && (
              <ul className="max-h-44 overflow-y-auto">
                {report.issues.map(issue => <li key={issue.row}>Row {issue.row} · {issue.reason}</li>)}
              </ul>
            )}
          </div>
        )}
        {data?.enabled && !data.paused && (
          <DialogFooter>
            <Button onClick={() => sync.mutate()} disabled={sync.isPending}>
              <RefreshCw className={sync.isPending ? "animate-spin" : ""} />
              {sync.isPending ? "Syncing…" : "Sync now"}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
