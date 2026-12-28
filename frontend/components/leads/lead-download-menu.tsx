"use client";

import { useMutation } from "@tanstack/react-query";
import { ChevronDown, Download, FileSpreadsheet, FileText, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { leadApi } from "@/lib/api-client/endpoints/lead.api";
import { describeRequestError, saveBlob } from "@/lib/api-client/endpoints/abandonment.recordings.api";
import type { LeadExportFormat, LeadListParams } from "@/lib/api-client/types/lead.types";

export const downloadError = (error: unknown) => describeRequestError(error, "The download could not be completed.");

/** Downloads leads as Excel or CSV: only the ticked ones when any are ticked, otherwise every lead the page's current filters match (across all pages). The server limits it to the leads the signed-in person may see. */
export function LeadDownloadMenu({ filters, total, selectedIds }: { filters: Omit<LeadListParams, "page" | "limit">; total: number; /** The ticked leads; empty when none are, or when all matching leads are selected. */ selectedIds: string[] }) {
  const download = useMutation({
    mutationFn: (format: LeadExportFormat) => (selectedIds.length > 0 ? leadApi.exportSelectedLeads(selectedIds, format) : leadApi.exportLeads(filters, format)),
    onSuccess: (file) => {
      saveBlob(file);
      toast.success(`Downloaded ${file.fileName}`);
    },
    onError: (error) => toast.error(downloadError(error)),
  });
  const count = selectedIds.length || total;
  const what = count === 0 ? "" : ` ${count.toLocaleString("en-IN")} ${selectedIds.length > 0 ? "selected " : ""}${count === 1 ? "lead" : "leads"}`;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="outline" size="sm" disabled={count === 0 || download.isPending} data-testid="lead-download" />}>
        {download.isPending ? <Loader2 className="animate-spin" /> : <Download />}
        {download.isPending ? "Preparing file…" : `Download${what}`}
        <ChevronDown className="size-3.5 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem onClick={() => download.mutate("xlsx")}>
          <FileSpreadsheet />
          Excel (.xlsx)
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => download.mutate("csv")}>
          <FileText />
          CSV (.csv)
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
