"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ComponentType } from "react";
import {
  LayoutDashboard,
  Users,
  ShoppingCart,
  Scale,
  Ticket,
  UsersRound,
  BarChart3,
  UserCog,
  Building2,
  Wallet,
  History,
  MessageCircle,
  FileText,
  Workflow,
  Send,
  Contact,
  Truck,
  Plug,
  Phone,
  Timer,
  Settings,
  AlertTriangle,
  RotateCcw,
  LifeBuoy,
  ChevronRight,
  Briefcase,
  ClipboardList,
  CalendarDays,
  Grid3x3,
  BadgeIndianRupee,
  Headphones,
} from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "@/components/ui/sidebar";
import { NavUser } from "@/components/nav-user";
import { PendingRefundBadge } from "@/components/refunds/pending-refund-badge";
import { OpenTicketBadge } from "@/components/tickets/open-ticket-badge";
import { BrandMark } from "@/components/brand-mark";
import { cn } from "@/lib/utils";
import type { CurrentUser } from "@/lib/api-client/types/auth.types";
import { filterNavSections } from "@/lib/module-access";
import { teamLeadNavItems } from "@/lib/section-access";
import { isAiAdoptionUser, navForWorkspace } from "@/lib/workspace";

interface NavItem {
  title: string;
  href?: string;
  icon: ComponentType<{ className?: string }>;
  // Only-ever-exact match: for a route that is itself a literal path-prefix of a sibling nav
  // item's href (WhatsApp vs. its own children like WhatsApp Templates, all under
  // /dashboard/whatsapp/...), so viewing Templates doesn't also light up the WhatsApp Inbox link.
  // Every other item keeps the default prefix match, which is what lets e.g. viewing an order's
  // detail page still highlight "Orders".
  exact?: boolean;
  // A collapsible parent group (e.g. "WhatsApp") instead of a direct link - has no href of its own,
  // only children. Only one level deep; nothing here needs more than that today.
  children?: NavItem[];
}

interface NavSection {
  label: string;
  items: NavItem[];
}

/**
 * Grouped so each role sees the same rhythm: where they are, who they work
 * with, then the pipeline itself.
 */
// const NAV_BY_ROLE: Record<CurrentUser["role"], NavSection[]> = {
//   SALESPERSON: [
//     { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
//     { title: "My Leads", href: "/dashboard/leads", icon: Users },
//     { title: "Interested Leads", icon: Target },
//     { title: "Orders", href: "/dashboard/orders", icon: ShoppingCart },
//     { title: "Customers", href: "/dashboard/customers", icon: Contact },
//     { title: "Audit Trail", href: "/dashboard/audit", icon: History },
//     { title: "WhatsApp Templates", href: "/dashboard/whatsapp/templates", icon: FileText },
//   ],
//   MANAGER: [
//     { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
//     { title: "Team", href: "/dashboard/team", icon: UsersRound },
//     { title: "Leads", icon: Users },
//     { title: "Orders", href: "/dashboard/orders", icon: ShoppingCart },
//     { title: "Customers", href: "/dashboard/customers", icon: Contact },
//     { title: "Reconciliation", href: "/dashboard/reconciliation", icon: Wallet },
//     { title: "Audit Trail", href: "/dashboard/audit", icon: History },
//     { title: "WhatsApp Status", href: "/dashboard/whatsapp", icon: MessageCircle, exact: true },
//     { title: "WhatsApp Templates", href: "/dashboard/whatsapp/templates", icon: FileText },
//     { title: "WhatsApp Campaigns", href: "/dashboard/whatsapp/campaigns", icon: Send },
//     { title: "Reports", icon: BarChart3 },
//   ],
//   ADMIN: [
//     { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
//     { title: "Users", href: "/dashboard/users", icon: UserCog },
//     { title: "Groups", icon: Building2 },
//     { title: "Leads", icon: Users },
//     { title: "Orders", href: "/dashboard/orders", icon: ShoppingCart },
//     { title: "Customers", href: "/dashboard/customers", icon: Contact },
//     { title: "Reconciliation", href: "/dashboard/reconciliation", icon: Wallet },
//     { title: "Audit Trail", href: "/dashboard/audit", icon: History },
//     { title: "WhatsApp Status", href: "/dashboard/whatsapp", icon: MessageCircle, exact: true },
//     { title: "WhatsApp Templates", href: "/dashboard/whatsapp/templates", icon: FileText },
//     { title: "WhatsApp Automations", href: "/dashboard/whatsapp/automations", icon: Workflow },
//     { title: "WhatsApp Campaigns", href: "/dashboard/whatsapp/campaigns", icon: Send },
//     { title: "Reports", icon: BarChart3 },
//     {
//       label: "Overview",
//       items: [
//         { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
//       ],
//     },
//     {
//       label: "Pipeline",
//       items: [
//         { title: "My Leads", href: "/dashboard/leads", icon: Users },
//         { title: "Interested Leads", icon: Target },
//         { title: "Orders", icon: ShoppingCart },
//       ],
//     },
//   ],
//   MANAGER: [
//     {
//       label: "Overview",
//       items: [
//         { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
//       ],
//     },
//     {
//       label: "People",
//       items: [
//         { title: "Team", href: "/dashboard/team", icon: UsersRound },
//         {
//           title: "Salespersons",
//           href: "/dashboard/salespersons",
//           icon: Contact,
//         },
//       ],
//     },
//     {
//       label: "Pipeline",
//       items: [
//         { title: "Leads", href: "/dashboard/leads", icon: Users },
//         { title: "Orders", icon: ShoppingCart },
//         { title: "Reports", icon: BarChart3 },
//       ],
//     },
//   ],
//   ADMIN: [
//     {
//       label: "Overview",
//       items: [
//         { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
//       ],
//     },
//     {
//       label: "Organization",
//       items: [
//         { title: "Users", href: "/dashboard/users", icon: UserCog },
//         { title: "Groups", icon: Building2 },
//       ],
//     },
//     {
//       label: "Pipeline",
//       items: [
//         { title: "Leads", href: "/dashboard/leads", icon: Users },
//         { title: "Orders", icon: ShoppingCart },
//         { title: "Reports", icon: BarChart3 },
//       ],
//     },
//   ],
// };

// "/dashboard" is the root of every page here, so it only matches exactly; other items
// also stay highlighted on their nested pages (e.g. an order's detail page) unless marked exact.

export const NAV_BY_ROLE: Record<CurrentUser["role"], NavSection[]> = {
  SALESPERSON: [
    {
      label: "Overview",
      items: [
        { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
        { title: "My Attendance", href: "/dashboard/my-attendance", icon: CalendarDays },
      ],
    },
    {
      label: "Pipeline",
      items: [
        { title: "My Leads", href: "/dashboard/leads", icon: Users },
        {
          title: "Abandoned Leads",
          href: "/dashboard/abandoned-leads",
          icon: AlertTriangle,
        },
        { title: "Orders", href: "/dashboard/orders", icon: ShoppingCart },
        { title: "My Orders", href: "/dashboard/my-orders", icon: ClipboardList },
        { title: "Offers", href: "/dashboard/offers", icon: Ticket },
      ],
    },
    {
      label: "Communication",
      items: [
        {
          title: "WhatsApp",
          icon: MessageCircle,
          children: [
            {
              title: "WhatsApp",
              href: "/dashboard/whatsapp",
              icon: MessageCircle,
              exact: true,
            },
            {
              title: "WhatsApp Templates",
              href: "/dashboard/whatsapp/templates",
              icon: FileText,
            },
          ],
        },
      ],
    },
    {
      label: "Administration",
      items: [
        { title: "Support Tickets", href: "/dashboard/tickets", icon: LifeBuoy },
        { title: "Audit Trail", href: "/dashboard/audit", icon: History },
      ],
    },
  ],

  MANAGER: [
    {
      label: "Overview",
      items: [
        { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
        { title: "Reports", href: "/dashboard/reports", icon: BarChart3 },
      ],
    },
    {
      label: "People",
      items: [
        { title: "Team", href: "/dashboard/team", icon: UsersRound },
        {
          title: "Salespersons",
          href: "/dashboard/salespersons",
          icon: Contact,
        },
        { title: "Attendance", href: "/dashboard/attendance", icon: Timer, exact: true },
        { title: "Attendance Calendar", href: "/dashboard/attendance/calendar", icon: CalendarDays },
      ],
    },
    {
      label: "Organization",
      items: [
        {
          title: "Virtual Numbers",
          href: "/dashboard/virtual-numbers",
          icon: Phone,
        },
      ],
    },
    {
      label: "Pipeline",
      items: [
        { title: "Leads", href: "/dashboard/leads", icon: Users },
        { title: "Orders", href: "/dashboard/orders", icon: ShoppingCart },
        { title: "Orders Dashboard", href: "/dashboard/orders-dashboard", icon: BarChart3 },
        { title: "Offers", href: "/dashboard/offers", icon: Ticket },
        { title: "Product Weights", href: "/dashboard/products", icon: Scale },
        {
          title: "Reconciliation",
          href: "/dashboard/reconciliation",
          icon: Wallet,
        },
        {
          title: "Refund Approvals",
          href: "/dashboard/refunds",
          icon: RotateCcw,
        },
        {
          title: "Shiprocket",
          href: "/dashboard/shiprocket",
          icon: Truck,
        },
        {
          title: "Abandoned Leads",
          href: "/dashboard/abandoned-leads",
          icon: AlertTriangle,
        },
        { title: "Call Recordings", href: "/dashboard/abandoned-leads/call-recordings", icon: Headphones },
        { title: "Performance Matrix", href: "/dashboard/performance-matrix", icon: Grid3x3 },
        { title: "Sales Incentives", href: "/admin/sales-incentives", icon: BadgeIndianRupee },
      ],
    },
    {
      label: "Communication",
      items: [
        { title: "WhatsApp Report Automation", href: "/dashboard/report-automation", icon: ClipboardList },
        {
          title: "WhatsApp",
          icon: MessageCircle,
          children: [
            {
              title: "WhatsApp",
              href: "/dashboard/whatsapp",
              icon: MessageCircle,
              exact: true,
            },
            {
              title: "WhatsApp Templates",
              href: "/dashboard/whatsapp/templates",
              icon: FileText,
            },
            {
              title: "WhatsApp Campaigns",
              href: "/dashboard/whatsapp/campaigns",
              icon: Send,
            },
          ],
        },
      ],
    },
    {
      label: "Administration",
      items: [
        { title: "Support Tickets", href: "/dashboard/tickets", icon: LifeBuoy },
        { title: "Audit Trail", href: "/dashboard/audit", icon: History },
      ],
    },
  ],

  ADMIN: [
    {
      label: "Overview",
      items: [
        { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
        { title: "Reports", href: "/dashboard/reports", icon: BarChart3 },
      ],
    },
    {
      label: "Organization",
      items: [
        { title: "Users", href: "/dashboard/users", icon: UserCog },
        { title: "Groups", href: "/dashboard/groups", icon: Building2 },
        { title: "Attendance", href: "/dashboard/attendance", icon: Timer, exact: true },
        { title: "Attendance Calendar", href: "/dashboard/attendance/calendar", icon: CalendarDays },
        { title: "Sources", href: "/dashboard/sources", icon: Plug },
        { title: "Integrations · Shopify", href: "/dashboard/integrations/shopify", icon: Plug },
        { title: "Coupons", href: "/dashboard/coupons", icon: Ticket },
        {
          title: "Virtual Numbers",
          href: "/dashboard/virtual-numbers",
          icon: Phone,
        },
      ],
    },
    {
      label: "Pipeline",
      items: [
        { title: "Leads", href: "/dashboard/leads", icon: Users },
        { title: "Segments", href: "/dashboard/segments", icon: Ticket },
        { title: "Orders", href: "/dashboard/orders", icon: ShoppingCart },
        { title: "Orders Dashboard", href: "/dashboard/orders-dashboard", icon: BarChart3 },
        { title: "Offers", href: "/dashboard/offers", icon: Ticket },
        { title: "Product Weights", href: "/dashboard/products", icon: Scale },
        {
          title: "Reconciliation",
          href: "/dashboard/reconciliation",
          icon: Wallet,
        },
        {
          title: "Refund Approvals",
          href: "/dashboard/refunds",
          icon: RotateCcw,
        },
        {
          title: "Shiprocket",
          href: "/dashboard/shiprocket",
          icon: Truck,
        },
        {
          title: "Abandoned Leads",
          href: "/dashboard/abandoned-leads",
          icon: AlertTriangle,
        },
        { title: "Call Recordings", href: "/dashboard/abandoned-leads/call-recordings", icon: Headphones },
        { title: "Performance Matrix", href: "/dashboard/performance-matrix", icon: Grid3x3 },
        { title: "Sales Incentives", href: "/admin/sales-incentives", icon: BadgeIndianRupee },
      ],
    },
    {
      label: "Communication",
      items: [
        { title: "WhatsApp Report Automation", href: "/dashboard/report-automation", icon: ClipboardList },
        {
          title: "WhatsApp",
          icon: MessageCircle,
          children: [
            {
              title: "WhatsApp",
              href: "/dashboard/whatsapp",
              icon: MessageCircle,
              exact: true,
            },
            {
              title: "WhatsApp Config",
              href: "/dashboard/whatsapp/cloud-config",
              icon: Settings,
            },
            {
              title: "WhatsApp Templates",
              href: "/dashboard/whatsapp/templates",
              icon: FileText,
            },
            {
              title: "WhatsApp Automations",
              href: "/dashboard/whatsapp/automations",
              icon: Workflow,
            },
            {
              title: "WhatsApp Campaigns",
              href: "/dashboard/whatsapp/campaigns",
              icon: Send,
            },
          ],
        },
      ],
    },
    {
      label: "Administration",
      items: [
        { title: "Support Tickets", href: "/dashboard/tickets", icon: LifeBuoy },
        { title: "Audit Trail", href: "/dashboard/audit", icon: History },
      ],
    },
  ],

  // HR handles team/salesperson management - nothing else is exposed.
  HR: [
    {
      label: "Organization",
      items: [
        { title: "Users", href: "/dashboard/staff", icon: UserCog },
        { title: "Teams", href: "/dashboard/groups", icon: Building2 },
      ],
    },
    {
      label: "Recruitment",
      items: [
        { title: "Jobs", href: "/dashboard/jobs", icon: Briefcase },
        { title: "Recruiters", href: "/dashboard/recruiters", icon: Contact },
      ],
    },
  ],

  // Recruiters only work the job applications assigned to them.
  RECRUITER: [
    {
      label: "Recruitment",
      items: [{ title: "My Applications", href: "/dashboard/applications", icon: ClipboardList }],
    },
  ],
};

// Roles without a dashboard land on their main work page instead.
export const HOME_BY_ROLE: Partial<Record<CurrentUser["role"], string>> = {
  HR: "/dashboard/staff",
  RECRUITER: "/dashboard/applications",
};

function isActivePath(pathname: string, href: string, exact = false) {
  return href === "/dashboard" || exact
    ? pathname === href
    : pathname === href || pathname.startsWith(`${href}/`);
}

/** A collapsible parent nav item (e.g. "WhatsApp"), holding its own open/closed state - expanded
 *  automatically whenever the current route is one of its children (covers both a fresh page load/
 *  refresh on a child route, and a client-side navigation into one while the sidebar stays mounted),
 *  and otherwise freely toggled by clicking the parent row. */
function CollapsibleNavItem({
  item,
  pathname,
}: {
  item: NavItem;
  pathname: string;
}) {
  const children = item.children ?? [];
  const hasActiveChild = children.some(
    (child) => child.href && isActivePath(pathname, child.href, child.exact),
  );
  const [open, setOpen] = useState(hasActiveChild);

  // Only a route change forces this open - a manual collapse must never be undone for an unrelated reason.
  // (Adjusting state during render when the path changes, rather than in an effect.)
  const [seenPathname, setSeenPathname] = useState(pathname);
  if (pathname !== seenPathname) {
    setSeenPathname(pathname);
    if (hasActiveChild) setOpen(true);
  }

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        onClick={() => setOpen((prev) => !prev)}
        isActive={hasActiveChild}
        aria-expanded={open}
        tooltip={item.title}
      >
        <item.icon />
        <span>{item.title}</span>
        <ChevronRight
          className={cn(
            "ml-auto transition-transform duration-200",
            open && "rotate-90",
          )}
        />
      </SidebarMenuButton>
      {open ? (
        <SidebarMenuSub>
          {children.map((child) =>
            child.href ? (
              <SidebarMenuSubItem key={child.title}>
                <SidebarMenuSubButton
                  render={<Link href={child.href} />}
                  isActive={isActivePath(pathname, child.href, child.exact)}
                >
                  <child.icon />
                  <span>{child.title}</span>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            ) : null,
          )}
        </SidebarMenuSub>
      ) : null}
    </SidebarMenuItem>
  );
}

export function AppSidebar({ user }: { user: CurrentUser }) {
  const pathname = usePathname();
  // A user restricted from some modules (user.blockedModules) simply does not get those entries; headings that end up empty go too.
  const base = filterNavSections(NAV_BY_ROLE[user.role], user.blockedModules);
  // Team Lead access: a telecaller an Admin opened sections to gets those pages (the Admin sidebar's own entries) right after Overview, on top of their normal ones.
  const teamLead = teamLeadNavItems(user, NAV_BY_ROLE.ADMIN);
  const allowed = teamLead.length > 0 ? [...base.slice(0, 1), { label: "Team Lead Access", items: teamLead }, ...base.slice(1)] : base;
  // A demo session shows the REAL menu of its role; screens without demo data open the consistent "not available in the demo" screen.
  const sections = navForWorkspace(user, allowed);
  const homeHref = HOME_BY_ROLE[user.role] ?? "/dashboard";

  return (
    <Sidebar collapsible="icon" variant="floating">
      {/* In icon mode the header/footer use the same padding as the menu groups so everything sits on one centre line. */}
      <SidebarHeader className="p-3 group-data-[collapsible=icon]:p-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="lg"
              className="hover:bg-transparent"
              render={<Link href={homeHref} />}
            >
              <BrandMark className="size-9 shrink-0" />
              <div className="flex min-w-0 flex-col leading-tight group-data-[collapsible=icon]:hidden">
                <span className="truncate text-base leading-tight font-semibold text-foreground">
                  Avance Sales CRM
                </span>
                <span className="truncate text-[0.7rem] text-muted-foreground">
                  {isAiAdoptionUser(user) ? "AI Adoption" : "Lead workspace"}
                </span>
              </div>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        {sections.map((section) => (
          <SidebarGroup key={section.label}>
            <SidebarGroupLabel>{section.label}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {section.items.map((item) =>
                  item.children ? (
                    <CollapsibleNavItem
                      key={item.title}
                      item={item}
                      pathname={pathname}
                    />
                  ) : (
                    <SidebarMenuItem key={item.title}>
                      {item.href ? (
                        <>
                          <SidebarMenuButton
                            render={<Link href={item.href} />}
                            isActive={pathname === item.href}
                            tooltip={item.title}
                          >
                            <item.icon />
                            <span>{item.title}</span>
                          </SidebarMenuButton>
                          {item.href === "/dashboard/refunds" ? (
                            <PendingRefundBadge />
                          ) : null}
                          {item.href === "/dashboard/tickets" ? (
                            <OpenTicketBadge />
                          ) : null}
                        </>
                      ) : (
                        <>
                          <SidebarMenuButton
                            disabled
                            tooltip={`${item.title} — coming soon`}
                          >
                            <item.icon />
                            <span>{item.title}</span>
                          </SidebarMenuButton>
                          <SidebarMenuBadge>soon</SidebarMenuBadge>
                        </>
                      )}
                    </SidebarMenuItem>
                  ),
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>

      <SidebarFooter className="p-3 group-data-[collapsible=icon]:p-2">
        <NavUser user={user} />
      </SidebarFooter>
    </Sidebar>
  );
}
