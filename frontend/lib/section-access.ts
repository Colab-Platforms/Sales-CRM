// Team Lead access, the app side. An Admin can open chosen Admin Panel sections to one telecaller (backend lib/sectionAccess.ts). The server decides and enforces: it knows the user's grants,
// and widens a request only when the request names the section (X-Access-Section) and is a read of that section's own endpoints. This file only decides what the app SHOWS (sidebar, page
// guards) and which section to name on a request - a convenience, never the protection.

interface SectionRoute {
  key: string;
  /** The section's page (and the sidebar link). Must match an item of the Admin sidebar - a test checks it. */
  href: string;
  /** The page itself only, or the page and everything below it. */
  exact?: boolean;
  /** Other pages that are part of this section (drill-downs). */
  also?: readonly string[];
}

/** The same six sections the server enforces, with the pages they own. */
export const SECTION_ROUTES: readonly SectionRoute[] = [
  { key: "dashboard", href: "/dashboard", exact: true, also: ["/dashboard/salespersons"] },
  { key: "reports", href: "/dashboard/reports", also: ["/dashboard/salespersons"] },
  { key: "attendance", href: "/dashboard/attendance", exact: true },
  { key: "attendance-calendar", href: "/dashboard/attendance/calendar" },
  { key: "orders-dashboard", href: "/dashboard/orders-dashboard" },
  { key: "performance-matrix", href: "/dashboard/performance-matrix" },
];

export const SECTION_HEADER = "X-Access-Section";

const owns = (pathname: string, base: string, exact = false) => pathname === base || (!exact && pathname.startsWith(`${base}/`));

interface AccessUser {
  role: string;
  sectionAccess?: readonly string[];
}

/** Every section whose page `pathname` belongs to (a drill-down page can belong to two). */
export function sectionsForPath(pathname: string): string[] {
  return SECTION_ROUTES.filter((s) => owns(pathname, s.href, s.exact) || (s.also ?? []).some((p) => owns(pathname, p))).map((s) => s.key);
}

export function hasSection(user: AccessUser | null | undefined, key: string): boolean {
  return user?.role === "SALESPERSON" && (user.sectionAccess ?? []).includes(key);
}

/**
 * What the report-style pages treat the signed-in user as: Admins and Managers as themselves; a telecaller holding `section` as an ADMIN (the server widens their reads of that section the same
 * way, so the page shows what the server will answer); everyone else null. A telecaller's own pages never go through this.
 */
export function reportRole(user: AccessUser | null | undefined, section?: string): "ADMIN" | "MANAGER" | null {
  if (!user) return null;
  if (user.role === "ADMIN" || user.role === "MANAGER") return user.role;
  return section && hasSection(user, section) ? "ADMIN" : null;
}

/**
 * Whether a telecaller may open `pathname`. A page that belongs to an Admin section needs that section (or, for a shared drill-down page, one of them); the telecaller's own Dashboard and
 * every page outside these sections are untouched here. Other roles are not judged here.
 */
export function canOpenPath(user: AccessUser | null | undefined, pathname: string): boolean {
  if (!user || user.role !== "SALESPERSON") return true;
  if (pathname === "/dashboard") return true;
  const owners = sectionsForPath(pathname).filter((key) => !(key === "dashboard" && pathname === "/dashboard"));
  if (owners.length === 0) return true;
  return owners.some((key) => hasSection(user, key));
}

/** The value for X-Access-Section on a request made from `pathname`: the granted sections that page belongs to, or undefined (the request is then the telecaller's own, as always). */
export function sectionHeaderValue(user: AccessUser | null | undefined, pathname: string): string | undefined {
  if (!user || user.role !== "SALESPERSON" || !(user.sectionAccess?.length)) return undefined;
  const named = sectionsForPath(pathname).filter((key) => user.sectionAccess!.includes(key));
  return named.length > 0 ? named.join(",") : undefined;
}

interface NavLike {
  title: string;
  href?: string;
  children?: NavLike[];
}

/**
 * The extra sidebar entries a telecaller's grants add: the Admin sidebar's own items (same title, icon and link, not a guessed list) for each granted section, in the Admin order. The
 * Dashboard is not repeated - every telecaller already has one, and the grant adds the team view to it.
 */
export function teamLeadNavItems<I extends NavLike>(user: AccessUser | null | undefined, adminSections: { items: I[] }[]): I[] {
  if (!user || user.role !== "SALESPERSON" || !(user.sectionAccess?.length)) return [];
  const wanted = new Set(SECTION_ROUTES.filter((s) => user.sectionAccess!.includes(s.key) && s.href !== "/dashboard").map((s) => s.href));
  return adminSections.flatMap((s) => s.items).filter((item) => item.href !== undefined && wanted.has(item.href));
}
