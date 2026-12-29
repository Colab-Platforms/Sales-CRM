// The app side of AI Adoption: the same CRM on its own tables (backend modules/workspace). The server decides which side a user is on (`user.workspace`) and refuses what that side does not have;
// this file is the one place that decides what the app shows there - the menu, the pages, and the features that belong to the main CRM only.
import type { CurrentUser } from "@/lib/api-client/types/auth.types";
import { useAuthStore } from "@/stores/auth-store";

export const isAiAdoptionUser = (user: Pick<CurrentUser, "workspace"> | null | undefined): boolean => user?.workspace === "ai_adoption";

/** In a component: is the signed-in user on the AI Adoption side? */
export const useIsAiAdoption = (): boolean => useAuthStore((s) => isAiAdoptionUser(s.user));

/** The pages that side has. Any other page, including one added later, stays hidden until it is listed here (and its requests are allowed in the backend's workspace.access.ts). */
const PAGES: readonly { path: string; exact?: boolean }[] = [
  { path: "/dashboard", exact: true },
  { path: "/dashboard/reports" },
  { path: "/dashboard/users" },
  { path: "/dashboard/groups" },
  { path: "/dashboard/leads" },
  { path: "/dashboard/segments" },
  { path: "/dashboard/whatsapp", exact: true },
  { path: "/dashboard/whatsapp/templates" },
  { path: "/dashboard/whatsapp/campaigns" },
  { path: "/dashboard/audit" },
  { path: "/dashboard/profile" },
];
const hasPage = (pathname: string) => PAGES.some((page) => pathname === page.path || (!page.exact && pathname.startsWith(`${page.path}/`)));

export function canOpenInWorkspace(user: Pick<CurrentUser, "workspace"> | null | undefined, pathname: string): boolean {
  return !isAiAdoptionUser(user) || hasPage(pathname);
}

interface NavLike {
  href?: string;
  children?: NavLike[];
}

/** The sidebar without the pages that side does not have; a group or heading left empty goes too. */
export function navForWorkspace<I extends NavLike, S extends { label: string; items: I[] }>(user: Pick<CurrentUser, "workspace">, sections: S[]): S[] {
  if (!isAiAdoptionUser(user)) return sections;
  const kept = <T extends NavLike>(items: T[]): T[] => items.flatMap((item) => {
    if (!item.children) return item.href && hasPage(item.href) ? [item] : [];
    const children = kept(item.children);
    return children.length > 0 ? [{ ...item, children }] : [];
  });
  return sections.map((section) => ({ ...section, items: kept(section.items) })).filter((section) => section.items.length > 0);
}
