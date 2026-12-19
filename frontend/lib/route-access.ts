// Role-based page access, the app side. The sidebar already HIDES links a role may not use, but a URL that is typed, bookmarked or linked used to open the page shell anyway
// (admin buttons, then an error box when the API said 403). This table is the one place that turns those URLs away: dashboard/layout.tsx redirects a role from a restricted path
// to its home page. The server refuses the same APIs on its own, so this is a convenience and a second layer, never the protection (backend routes.access-matrix test pins that).
//
// How it works:
//  - Only paths listed here are restricted. Anything NOT listed stays open, so a page nobody audited can never be locked out by accident.
//  - The most specific (longest) matching path wins, so a sub-page can be stricter or looser than its parent (see /whatsapp/campaigns/new).
//  - `exact` matches that path only (not its sub-pages): /salespersons is the Manager's list, /salespersons/[id] is a report Admin may open too.
//  - Keep it in step with NAV_BY_ROLE in components/app-sidebar.tsx: lib/route-access.test.ts fails if a role's own sidebar link is turned away.

export type AppRole = "ADMIN" | "MANAGER" | "HR" | "SALESPERSON" | "RECRUITER";

interface Rule {
  path: string;
  roles: readonly AppRole[];
  exact?: boolean;
}

const A: AppRole = "ADMIN";
const M: AppRole = "MANAGER";
const H: AppRole = "HR";
const S: AppRole = "SALESPERSON";
const R: AppRole = "RECRUITER";

export const ROUTE_RULES: readonly Rule[] = [
  // People and organisation
  { path: "/dashboard/staff", roles: [A, H] },
  { path: "/dashboard/groups", roles: [A, H] },
  { path: "/dashboard/recruiters", roles: [A, H] },
  { path: "/dashboard/sources", roles: [A] },
  { path: "/dashboard/virtual-numbers", roles: [A, M] },
  { path: "/dashboard/team", roles: [M] },
  { path: "/dashboard/salespersons", roles: [M], exact: true }, // the Manager's own list
  { path: "/dashboard/salespersons", roles: [A, M] }, // a salesperson's report: Admin may open it too
  // Recruitment
  { path: "/dashboard/jobs", roles: [A, H] },
  { path: "/dashboard/applications", roles: [A, H, R] },
  // WhatsApp: the inbox and templates are for the telecalling roles; configuration and campaigns are narrower
  { path: "/dashboard/whatsapp", roles: [A, M, S] },
  { path: "/dashboard/whatsapp/cloud-config", roles: [A] },
  { path: "/dashboard/whatsapp/campaigns", roles: [A, M] },
  { path: "/dashboard/whatsapp/campaigns/new", roles: [A] },
  { path: "/dashboard/whatsapp/status", roles: [A, M] },
  // Pipeline and money (HR and Recruiter have no leads, orders or payments)
  { path: "/dashboard/leads", roles: [A, M, S] },
  { path: "/dashboard/customers", roles: [A, M, S] },
  { path: "/dashboard/orders", roles: [A, M, S] },
  { path: "/dashboard/offers", roles: [A, M, S] },
  { path: "/dashboard/audit", roles: [A, M, S] },
  { path: "/dashboard/tickets", roles: [A, M, S] },
  { path: "/dashboard/abandoned-leads", roles: [A, M, H, S] }, // HR distributes abandoned leads (the API lets HR list them)
  { path: "/dashboard/shiprocket", roles: [A, M] },
  { path: "/dashboard/reconciliation", roles: [A, M] },
];

const matches = (rule: Rule, pathname: string) => (rule.exact ? pathname === rule.path : pathname === rule.path || pathname.startsWith(`${rule.path}/`));

/** The rule that governs `pathname`: longest path first, an `exact` rule before a prefix rule of the same path. */
function ruleFor(pathname: string): Rule | undefined {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return ROUTE_RULES.filter((r) => matches(r, clean)).sort((a, b) => b.path.length - a.path.length || Number(!!b.exact) - Number(!!a.exact))[0];
}

/** True when `role` may open `pathname`. Unlisted paths are open. */
export function isPathAllowedForRole(role: string | undefined, pathname: string): boolean {
  const rule = ruleFor(pathname);
  if (!rule) return true;
  return role !== undefined && (rule.roles as readonly string[]).includes(role);
}
