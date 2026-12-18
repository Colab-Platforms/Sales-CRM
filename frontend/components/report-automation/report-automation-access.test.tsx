// Who sees WhatsApp Report Automation: the sidebar entry, the page address, and the two tabs, for Admin, Manager and Salesperson. Rendered on the server: no request is made.
// Run with: ../backend/node_modules/.bin/tsx --test components/report-automation/report-automation-access.test.tsx
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NAV_BY_ROLE } from "@/components/app-sidebar";
import { filterNavSections, isPathBlocked } from "@/lib/module-access";
import type { CurrentUser, Role } from "@/lib/api-client/types/auth.types";
import { useAuthStore } from "@/stores/auth-store";
import { ReportAutomationPage } from "./report-automation-page";
import { CustomerMessageSection } from "./customer-message-section";

const PATH = "/dashboard/report-automation";
// What the server sends for the Manager who stays restricted from other modules (backend userModuleAccess.ts).
const RESTRICTED_MANAGER = ["offers", "product-weights", "reconciliation", "shiprocket", "performance-matrix", "audit-trail"];

// A server render reads the store's INITIAL state, so the signed-in user is put there for one test at a time.
const initial = useAuthStore.getInitialState();
afterEach(() => { initial.user = null; });
function render(role: Role, element: React.ReactElement, extra: Partial<CurrentUser> = {}) {
  initial.user = { id: "u1", name: "Test", username: "test", role, status: "ACTIVE", ...extra } as CurrentUser;
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{element}</QueryClientProvider>);
}
const hrefs = (role: Role, blocked?: string[]) => filterNavSections(NAV_BY_ROLE[role], blocked).flatMap((s) => s.items.flatMap((i) => [i.href, ...(i.children?.map((c) => c.href) ?? [])]));

describe("sidebar and page address", () => {
  it("Admin, Manager and the otherwise-restricted Manager have the entry and may open the address; a Salesperson has no entry", () => {
    for (const [role, blocked] of [["ADMIN", []], ["MANAGER", []], ["MANAGER", RESTRICTED_MANAGER]] as [Role, string[]][]) {
      assert.ok(hrefs(role, blocked).includes(PATH), `${role} ${blocked.length}`);
      assert.equal(isPathBlocked(PATH, blocked), false);
    }
    assert.ok(!hrefs("SALESPERSON").includes(PATH));
  });

  it("the other restrictions of that Manager are unchanged", () => {
    for (const path of ["/dashboard/offers", "/dashboard/shiprocket", "/dashboard/audit"]) assert.equal(isPathBlocked(path, RESTRICTED_MANAGER), true, path);
  });
});

describe("the page itself", () => {
  for (const [what, role, extra] of [["Admin", "ADMIN", {}], ["Manager", "MANAGER", {}], ["restricted Manager", "MANAGER", { blockedModules: RESTRICTED_MANAGER }]] as [string, Role, Partial<CurrentUser>][]) {
    it(`${what}: both tabs, Daily report and Customer Message`, () => {
      const html = render(role, <ReportAutomationPage />, extra);
      assert.match(html, /data-testid="tab-daily"[^>]*>Daily report</);
      assert.match(html, /data-testid="tab-customer"[^>]*>Customer Message</);
      assert.doesNotMatch(html, /report-automation-forbidden/);
    });
  }

  it("Admin and Manager get the Customer Message section", () => {
    for (const role of ["ADMIN", "MANAGER"] as Role[]) assert.match(render(role, <CustomerMessageSection />), /data-testid="customer-message"/, role);
  });

  for (const role of ["SALESPERSON", "HR", "RECRUITER"] as Role[]) {
    it(`${role} typing the address: told who the page is for, with no tab and no Customer Message section`, () => {
      const html = render(role, <ReportAutomationPage />);
      assert.match(html, /report-automation-forbidden/);
      assert.match(html, /available to Admin and Manager users only/);
      assert.doesNotMatch(html, /tab-daily|tab-customer|Customer Message/);
      assert.equal(render(role, <CustomerMessageSection />), "");
    });
  }

  it("Admin and Manager can both add a contact and pick from Saved, Previously messaged and All CRM contacts; only an Admin gets the remove column", () => {
    for (const [what, role, extra] of [["Admin", "ADMIN", {}], ["Manager", "MANAGER", {}], ["restricted Manager", "MANAGER", { blockedModules: RESTRICTED_MANAGER }]] as [string, Role, Partial<CurrentUser>][]) {
      const html = render(role, <CustomerMessageSection />, extra);
      assert.match(html, /data-testid="cm-add-contact"/, `${what}: Add Contact`);
      assert.match(html, /data-testid="cm-recipients-add-contact"/, `${what}: Add Contact in the Recipients section`);
      for (const source of ["saved", "previous", "crm"]) assert.match(html, new RegExp(`data-testid="cm-source-${source}"`), `${what}: ${source}`);
      assert.match(html, /Previously messaged/, what);
    }
    assert.match(render("MANAGER", <CustomerMessageSection />), /A contact you add joins your team/);
    for (const role of ["SALESPERSON", "HR", "RECRUITER"] as Role[]) assert.doesNotMatch(render(role, <CustomerMessageSection />), /cm-recipients-add-contact|cm-add-contact/, role);
    assert.doesNotMatch(render("ADMIN", <CustomerMessageSection />), /A contact you add joins your team/);
  });

  it("a demo session is unchanged: the daily report only, without tabs", () => {
    assert.doesNotMatch(render("MANAGER", <ReportAutomationPage />, { demo: true }), /tab-customer/);
  });
});
