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
import { HOME_BY_ROLE, NAV_BY_ROLE } from "@/components/app-sidebar";
import { isPathBlocked } from "@/lib/module-access";
import { isPathAllowedForRole } from "@/lib/route-access";

function DashboardShell({ children }: { children: ReactNode }) {
  const user = useAuthStore((s) => s.user);
  const pathname = usePathname();
  const router = useRouter();
  // A module this user is restricted from: its URL (typed, bookmarked or linked) sends them to the dashboard. The server refuses the module's API as well.
  const blocked = isPathBlocked(pathname, user?.blockedModules);
  // A page this ROLE does not use (lib/route-access.ts): the sidebar hides its link, and a typed or bookmarked URL is sent to the role's home page instead of opening the page shell.
  const roleDenied = user ? !isPathAllowedForRole(user.role, pathname) : false;
  const redirectTo = (roleDenied && user ? HOME_BY_ROLE[user.role] : undefined) ?? "/dashboard";
  useEffect(() => {
    if (blocked || roleDenied) router.replace(redirectTo);
  }, [blocked, roleDenied, redirectTo, router]);
  if (!user || blocked || roleDenied) return null;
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
        {/* Global: starts the salesperson's shift and holds their presence stream open on any page. */}
        {demo ? null : <AttendanceProvider />}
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
