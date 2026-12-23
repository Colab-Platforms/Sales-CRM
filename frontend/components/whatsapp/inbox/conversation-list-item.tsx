import { Archive, ArchiveRestore } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDate } from "@/lib/order-status";
import { MessageStatusBadge } from "../conversation/message-status-badge";
import Link from "next/link";
import type { ConversationSummary } from "@/lib/api-client/types/whatsapp-history.types";
import type { DistributorConversationSummary } from "@/lib/api-client/types/whatsapp-lead-bulk.types";

const TIME_FORMAT = new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit" });

// WhatsApp's own convention: today shows a time, anything older shows a short date - reuses the
// existing formatDate helper rather than inventing a second date-formatting utility.
function listTimestamp(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();
  return isToday ? TIME_FORMAT.format(date) : formatDate(iso);
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return (parts[0]![0] + (parts.length > 1 ? parts[parts.length - 1]![0] : "")).toUpperCase();
}

export function ConversationListItem({
  conversation,
  selected,
  onSelect,
  onArchiveToggle,
  selectionMode,
  checked,
  onToggleSelect,
  distributor,
}: {
  conversation: ConversationSummary;
  /** Lead Distributors tab: who owns the lead and its campaign segment, with a link to the CRM lead. */
  distributor?: DistributorConversationSummary;
  selected: boolean;
  onSelect: () => void;
  /** Asks the parent to archive (or, in the Archived view, restore) this conversation - the parent owns the confirmation. */
  onArchiveToggle?: () => void;
  /** Part 3 (WhatsApp Inbox): when true, the row toggles a checkbox instead of opening the conversation. */
  selectionMode?: boolean;
  checked?: boolean;
  onToggleSelect?: () => void;
}) {
  const { lastMessage } = conversation;
  const preview =
    lastMessage.body ||
    (lastMessage.templateName ? `Template: ${lastMessage.templateName}` : lastMessage.messageType === "TEMPLATE" ? "(template message)" : lastMessage.messageType === "MEDIA" ? "File received" : "—");

  const archiveLabel = conversation.archived ? "Restore to inbox" : "Archive conversation";
  const activate = selectionMode ? onToggleSelect : onSelect;
  return (
    <li className="group relative">
      {/* A native <button> cannot validly contain a real <input type="checkbox"> (invalid HTML
          nesting, inconsistent click/focus behavior across browsers) - this is a div with button
          semantics instead, so the checkbox below is a normal sibling control, not nested inside one. */}
      <div
        role="button"
        tabIndex={0}
        onClick={activate}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            activate?.();
          }
        }}
        aria-current={!selectionMode && selected}
        aria-pressed={selectionMode ? checked : undefined}
        className={cn(
          "flex w-full cursor-pointer items-center gap-3 border-b px-3 py-3 text-left transition-colors last:border-b-0 hover:bg-muted/50",
          selected && !selectionMode && "bg-muted",
          checked && selectionMode && "bg-primary/5",
        )}
      >
        {selectionMode ? (
          <input
            type="checkbox"
            checked={Boolean(checked)}
            onChange={onToggleSelect}
            onClick={(e) => e.stopPropagation()}
            aria-label={`Select ${conversation.name}`}
            className="size-4 shrink-0 accent-primary"
          />
        ) : null}
        <span
          className={cn(
            "flex size-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold",
            selected ? "bg-primary text-primary-foreground" : "bg-muted-foreground/15 text-muted-foreground",
          )}
          aria-hidden="true"
        >
          {initials(conversation.name)}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className={cn("truncate text-sm", conversation.awaitingReply ? "font-semibold" : "font-medium")}>{conversation.name}</span>
              <span
                className={cn(
                  "shrink-0 rounded-full px-1.5 py-0.5 text-[0.6rem] font-semibold uppercase tracking-wide",
                  conversation.mode === "AI" ? "bg-violet-500/15 text-violet-600 dark:text-violet-400" : "bg-muted text-muted-foreground",
                )}
                title={conversation.mode === "AI" ? "AI is handling this conversation" : "A human is handling this conversation"}
              >
                {conversation.mode}
              </span>
            </span>
            <span className="shrink-0 text-[0.7rem] text-muted-foreground">{listTimestamp(lastMessage.at)}</span>
          </div>
          <div className="mt-0.5 flex items-center justify-between gap-2">
            <span className={cn("truncate text-xs", conversation.awaitingReply ? "font-medium text-foreground" : "text-muted-foreground")}>{preview}</span>
            {conversation.unreadCount > 0 ? (
              <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-[0.65rem] font-semibold text-primary-foreground" role="status" aria-label={`${conversation.unreadCount} unread`}>
                {conversation.unreadCount > 9 ? "9+" : conversation.unreadCount}
              </span>
            ) : conversation.awaitingReply ? (
              <span className="flex size-2 shrink-0 rounded-full bg-primary" role="status" aria-label="Awaiting your reply" />
            ) : null}
          </div>
          <div className="mt-1 flex items-center gap-1.5">
            <MessageStatusBadge status={lastMessage.status} />
            <span className="truncate text-xs text-muted-foreground">{conversation.mobile ?? "—"}</span>
            {conversation.assignedTo ? <span className="truncate text-xs text-muted-foreground">· {conversation.assignedTo.name}</span> : null}
          </div>
          {distributor ? (
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.7rem] text-muted-foreground" data-testid="distributor-meta">
              <Link href={`/dashboard/leads/${distributor.leadId}`} onClick={(e) => e.stopPropagation()} className="font-medium text-primary hover:underline" title="Open the CRM lead">
                {distributor.leadNumber}
              </Link>
              {distributor.segments.length > 0 ? <span>{distributor.segments.join(", ")}</span> : null}
              <span>Manager: {distributor.assignedManager?.name ?? "—"}</span>
              <span>Salesperson: {distributor.salesperson?.name ?? "—"}</span>
            </div>
          ) : null}
        </div>
      </div>
      {onArchiveToggle && !selectionMode ? (
        <button
          type="button"
          onClick={onArchiveToggle}
          aria-label={archiveLabel}
          title={archiveLabel}
          className="absolute right-2 bottom-2 rounded-md p-1 text-muted-foreground opacity-100 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 md:opacity-0 md:group-hover:opacity-100"
        >
          {conversation.archived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
        </button>
      ) : null}
    </li>
  );
}
