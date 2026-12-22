import { Role } from "../../generated/prisma/enums.js";

// Team Lead access: an Admin can open chosen Admin Panel sections to ONE telecaller without changing their role. The grant is stored (user_section_access) and enforced here, on the server.
//
// How a grant works. A telecaller keeps the SALESPERSON role and their own pages. For a request that (1) carries the header X-Access-Section naming a section they were granted,
// (2) is a read (GET/HEAD) and (3) is one of that section's listed endpoints, the request - and only that request - is evaluated as ADMIN, so the existing Admin/Manager route gates and
// all-teams data scope apply unchanged. Nothing else is reachable: not the section's writes, not any other Admin endpoint (users, passwords, deletion, integrations, ...), and not an
// endpoint of a section that was not granted. Without the header the request is the telecaller's own, exactly as before - which is what keeps shared endpoints (e.g. /attendance/records,
// used by a telecaller's own My Attendance) from ever widening by accident.
//
// Every section here is read-only in the application today, so a grant is read access. Sensitive Admin sections (Users, Groups, passwords, deletion, Integrations, WhatsApp configuration,
// Coupons, Segments, Sources, ...) and Leads (the Admin and telecaller lead screens share one page and endpoint, which this per-request scheme cannot safely tell apart) are NOT grantable.

export interface SectionRule {
  /** Matched against the path under /api, without a trailing slash. */
  path: RegExp;
}

export interface SectionDef {
  key: string;
  label: string;
  description: string;
  /** The page the section lives on (also the sidebar link). */
  href: string;
  /** Read endpoints the grant opens. */
  api: readonly SectionRule[];
}

// Manager analytics (Dashboard + Reports + drill-down). Same endpoints the Admin pages call; ADMIN scope = every team.
const ANALYTICS: readonly SectionRule[] = [
  { path: /^\/manager\/analytics$/ },
  { path: /^\/manager\/analytics\/orders\.csv$/ },
  { path: /^\/manager\/analytics\/segment$/ },
  { path: /^\/manager\/analytics\/segment\/export\.xlsx$/ },
  { path: /^\/manager\/analytics\/segment\/details$/ },
  { path: /^\/manager\/analytics\/segment\/details\/export\.xlsx$/ },
  { path: /^\/manager\/analytics\/segment\/leads\/[^/]+\/history$/ },
  { path: /^\/manager\/analytics\/salespersons\/[^/]+$/ },
];

export const SECTIONS: readonly SectionDef[] = [
  {
    key: "dashboard",
    label: "Dashboard",
    description: "Team-wide performance on the Dashboard: every telecaller's calls, orders and conversion, plus the lead distribution board.",
    href: "/dashboard",
    api: [...ANALYTICS, { path: /^\/abandonments\/distribution$/ }],
  },
  {
    key: "reports",
    label: "Reports",
    description: "The Reports page: salesperson-level performance, daily calls, productivity and conversion for every team, with filters and exports.",
    href: "/dashboard/reports",
    api: ANALYTICS,
  },
  {
    key: "attendance",
    label: "Attendance",
    description: "The live attendance board and daily report for every telecaller (read-only).",
    href: "/dashboard/attendance",
    api: [{ path: /^\/attendance\/team$/ }, { path: /^\/attendance\/team\/stream$/ }, { path: /^\/attendance\/records$/ }, { path: /^\/attendance\/report$/ }],
  },
  {
    key: "attendance-calendar",
    label: "Attendance Calendar",
    description: "Month-by-month attendance for every telecaller (read-only).",
    href: "/dashboard/attendance/calendar",
    api: [{ path: /^\/attendance\/records$/ }],
  },
  {
    key: "orders-dashboard",
    label: "Orders Dashboard",
    description: "Website orders, abandoned checkouts and telecaller order performance (read-only).",
    href: "/dashboard/orders-dashboard",
    api: [{ path: /^\/orders-dashboard(\/.*)?$/ }],
  },
  {
    key: "performance-matrix",
    label: "Performance Matrix",
    description: "The all-teams performance matrix (read-only).",
    href: "/dashboard/performance-matrix",
    api: [{ path: /^\/performance-matrix$/ }],
  },
];

export const SECTION_KEYS: readonly string[] = SECTIONS.map((s) => s.key);

export function isSectionKey(value: string): boolean {
  return SECTION_KEYS.includes(value);
}

/** The request header the app sends with the section the current page belongs to (comma-separated when a page serves more than one). */
export const SECTION_HEADER = "x-access-section";

export function parseSectionHeader(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(",") : (value ?? "");
  return [...new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))].slice(0, 5);
}

/**
 * The section (if any) that lets a telecaller make this request as ADMIN. Pure: `granted` is what they hold, `claimed` what the request names. A section counts only when it is both
 * granted and claimed, the request is a read, and the path is one of that section's endpoints.
 */
export function sectionGrantingRequest(args: { role: string; granted: readonly string[]; claimed: readonly string[]; method: string; path: string }): string | null {
  if (args.role !== Role.SALESPERSON) return null;
  const method = args.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return null;
  const path = args.path.length > 1 ? args.path.replace(/\/+$/, "") : args.path;
  for (const def of SECTIONS) {
    if (!args.granted.includes(def.key) || !args.claimed.includes(def.key)) continue;
    if (def.api.some((rule) => rule.path.test(path))) return def.key;
  }
  return null;
}

/** The path under /api for a request (the full original URL: routers mount at different depths), without the query string. */
export function apiPathOf(originalUrl: string): string {
  const noQuery = originalUrl.split("?")[0] ?? "";
  return noQuery.replace(/^\/api(?=\/|$)/, "") || "/";
}

/** What the admin screen needs to build its checkboxes: the same list the server enforces. */
export function sectionCatalog(): Array<Pick<SectionDef, "key" | "label" | "description" | "href">> {
  return SECTIONS.map(({ key, label, description, href }) => ({ key, label, description, href }));
}
