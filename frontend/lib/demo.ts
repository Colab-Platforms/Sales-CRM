// DEMO MODE (client side). A demo session is a separate kind of session: its token is issued by the demo service (never by /auth/login), it lives in sessionStorage
// for this tab only, and every API request it makes is rewritten to the demo service (see lib/api-client/client.ts), so none can reach the normal CRM routes.
// The server enforces all of this independently: a demo token is not valid for the real API, and the demo service refuses writes and integrations.
import type { CurrentUser, Role } from "@/lib/api-client/types/auth.types";

export const DEMO_TOKEN_KEY = "crm-demo-token";
export const DEMO_PATH_PREFIX = "/demo";

export type DemoRole = Extract<Role, "ADMIN" | "MANAGER" | "HR" | "SALESPERSON">;
export const DEMO_ROLE_OPTIONS: { value: DemoRole; label: string }[] = [
  { value: "ADMIN", label: "Admin" },
  { value: "MANAGER", label: "Manager" },
  { value: "HR", label: "HR" },
  { value: "SALESPERSON", label: "Telecaller" },
];
export const demoRoleLabel = (role: Role): string => DEMO_ROLE_OPTIONS.find((o) => o.value === role)?.label ?? role;

export const isDemoUser = (user: Pick<CurrentUser, "demo"> | null | undefined): boolean => user?.demo === true;

/** The request path for a demo session: always under /demo, so nothing is sent to a normal route. */
export function demoUrl(url: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) return url; // absolute URLs are not API calls of this app
  const path = url.startsWith("/") ? url : `/${url}`;
  return path === DEMO_PATH_PREFIX || path.startsWith(`${DEMO_PATH_PREFIX}/`) ? path : `${DEMO_PATH_PREFIX}${path}`;
}

export function saveDemoToken(token: string): void {
  try {
    sessionStorage.setItem(DEMO_TOKEN_KEY, token);
  } catch {
    // private mode: the session simply will not survive a reload
  }
}
export function readDemoToken(): string | null {
  try {
    return sessionStorage.getItem(DEMO_TOKEN_KEY);
  } catch {
    return null;
  }
}
export function clearDemoToken(): void {
  try {
    sessionStorage.removeItem(DEMO_TOKEN_KEY);
  } catch {
    // nothing to clear
  }
}

/**
 * Screens that have demo data and workflows. The demo menus are the REAL menus of each role (nothing is hidden); a menu page that is not in this list yet opens the
 * consistent "not available in the demo" screen instead of a broken page. Detail pages (a lead, an order, a job ...) are covered by their list's prefix.
 */
export const DEMO_IMPLEMENTED_PREFIXES: string[] = [
  "/dashboard",
  "/dashboard/reports",
  "/dashboard/users",
  "/dashboard/staff",
  "/dashboard/groups",
  "/dashboard/leads",
  "/dashboard/orders",
  "/dashboard/offers",
  "/dashboard/products",
  "/dashboard/team",
  "/dashboard/salespersons",
  "/dashboard/jobs",
  "/dashboard/recruiters",
  "/dashboard/coupons",
  "/dashboard/segments",
  "/dashboard/sources",
  "/dashboard/tickets",
  "/dashboard/virtual-numbers",
  "/dashboard/reconciliation",
  "/dashboard/refunds",
  "/dashboard/shiprocket",
  "/dashboard/audit",
  "/dashboard/my-orders",
  "/dashboard/integrations",
  "/dashboard/orders-dashboard",
  "/dashboard/attendance",
  "/dashboard/my-attendance",
  "/dashboard/abandoned-leads",
  "/dashboard/performance-matrix",
  "/dashboard/report-automation",
  "/dashboard/whatsapp",
  "/dashboard/customers",
  "/dashboard/profile",
  "/admin/sales-incentives",
];

/** Pages reached from inside the app (a link, not a menu entry): open to every demo role, whose own data the demo API still scopes and gates. */
export const DEMO_LINKED_PREFIXES: string[] = ["/dashboard/customers", "/dashboard/profile"];

/** The one message shown wherever the demo has no data for a screen (the demo API answers the same words for an unimplemented endpoint). */
export const DEMO_UNAVAILABLE_MESSAGE = "This screen or feature is not available in the demo.";

/** Whether a dashboard URL is covered by the demo AND belongs to the role's real menu (`menuHrefs`), detail pages included. */
export function isDemoPathAvailable(pathname: string, menuHrefs: readonly string[]): boolean {
  const path = pathname.replace(/\/+$/, "") || "/dashboard";
  if (path === "/dashboard") return true; // the dashboard page itself sends HR to its own home page
  const covers = (list: readonly string[]) => list.some((href) => path === href || (href !== "/dashboard" && path.startsWith(`${href}/`)));
  return covers(DEMO_IMPLEMENTED_PREFIXES) && (covers(menuHrefs) || covers(DEMO_LINKED_PREFIXES));
}
