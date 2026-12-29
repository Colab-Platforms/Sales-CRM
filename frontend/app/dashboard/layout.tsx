"use client";

import { useEffect, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { AuthGuard } from "@/components/auth-guard";
import { AppSidebar } from "@/components/app-sidebar";
import { SiteHeader } from "@/components/site-header";
import { FollowUpReminders } from "@/components/follow-ups/follow-up-reminders";
import { AttendanceProvider } from "@/components/attendance/attendance-provider";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { useAuthStore } from "@/stores/auth-store";
import { DemoBanner } from "@/components/demo/demo-bar";
import { DemoUnavailable } from "@/components/demo/demo-unavailable";
import { isDemoPathAvailable, isDemoUser } from "@/lib/demo";
import { NAV_BY_ROLE } from "@/components/app-sidebar";
import { isPathBlocked } from "@/lib/module-access";
import { canOpenPath } from "@/lib/section-access";
import { canOpenInWorkspace, isAiAdoptionUser } from "@/lib/workspace";

function DashboardShell({ children }: { children: ReactNode }) {
  const user = useAuthStore((s) => s.user);
  const pathname = usePathname();
  const router = useRouter();
  // A module this user is restricted from: its URL (typed, bookmarked or linked) sends them to the dashboard. The server refuses the module's API as well.
  // Team Lead access: a telecaller reaches an Admin section's page only when an Admin granted it (the server refuses the section's data otherwise).
  const blocked = isPathBlocked(pathname, user?.blockedModules) || !canOpenPath(user, pathname) || !canOpenInWorkspace(user, pathname);
  useEffect(() => {
    if (blocked) router.replace("/dashboard");
  }, [blocked, router]);
  if (!user || blocked) return null;
  // A DEMO session: banner on every page, the demo role switcher in the header, and none of the real-time pieces (reminder pop-ups, shift stream) that talk to live services.
  const demo = isDemoUser(user);

  return (
    <SidebarProvider>
      <AppSidebar user={user} />
      {/* <SidebarInset> */}
      {/* <div className="flex flex-1 flex-col gap-6 p-6">{children}</div> */}
      {/* Transparent so the paper dot-grid painted on <body> shows in the gutters. */}
      {/* min-w-0: a flex child otherwise grows to its widest content, so one wide table would stretch the whole
          page and slide it sideways under the sidebar. With it, wide tables scroll inside their own container. */}
      <SidebarInset className="min-w-0 bg-transparent">
        {demo ? <DemoBanner /> : null}
        <SiteHeader showFollowUps={user.role !== "HR" && user.role !== "RECRUITER"} demoRole={demo ? user.role : undefined} />
        {/* Global: call back / follow-up reminders fire on any dashboard page -
            except HR, who has no leads and isn't allowed to hit this endpoint. */}
        {!demo && user.role !== "HR" && user.role !== "RECRUITER" ? <FollowUpReminders /> : null}
        {/* Global: while the user is clocked in, holds their presence stream open on any page. */}
        {demo || isAiAdoptionUser(user) ? null : <AttendanceProvider />}
        <div className="mx-auto flex w-full max-w-[1600px] min-w-0 flex-1 flex-col gap-6 p-4 sm:p-6 lg:p-8">
          {demo && !isDemoPathAvailable(pathname, NAV_BY_ROLE[user.role].flatMap((s) => s.items.flatMap((i) => [i.href, ...(i.children?.map((c) => c.href) ?? [])]).filter((h): h is string => Boolean(h)))) ? <DemoUnavailable /> : children}
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <AuthGuard>
      <DashboardShell>{children}</DashboardShell>
    </AuthGuard>
  );
}
