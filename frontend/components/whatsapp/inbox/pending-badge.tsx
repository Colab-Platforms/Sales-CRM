/** The small round number beside a tab: conversations waiting for a staff reply (not unread messages). Nothing is shown at 0. */
export function PendingBadge({ count, label }: { count: number | undefined; label: string }) {
  if (!count || count <= 0) return null;
  return (
    <span data-testid="pending-badge" aria-label={`${count} ${label} waiting for a reply`} className="ml-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-red-600 px-1.5 text-[11px] font-semibold leading-none text-white">
      {count > 99 ? "99+" : count}
    </span>
  );
}
