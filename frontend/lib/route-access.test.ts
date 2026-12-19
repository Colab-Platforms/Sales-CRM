// Run with: ../backend/node_modules/.bin/tsx --test lib/route-access.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HOME_BY_ROLE, NAV_BY_ROLE } from "../components/app-sidebar";
import { isPathAllowedForRole, ROUTE_RULES, type AppRole } from "./route-access";

const ROLES: AppRole[] = ["ADMIN", "MANAGER", "HR", "SALESPERSON", "RECRUITER"];
const hrefs = (role: AppRole) =>
  NAV_BY_ROLE[role].flatMap((s) => s.items.flatMap((i) => [i.href, ...(i.children?.map((c) => c.href) ?? [])])).filter((h): h is string => Boolean(h));
const who = (path: string) => ROLES.filter((r) => isPathAllowedForRole(r, path));

describe("route access: nobody is locked out of their own sidebar", () => {
  for (const role of ROLES) {
    it(`${role}: every sidebar link (and a sub-page of it) is allowed`, () => {
      for (const href of hrefs(role)) {
        assert.ok(isPathAllowedForRole(role, href), `${role} is refused its own sidebar link ${href}`);
        assert.ok(isPathAllowedForRole(role, `${href}/some-id`), `${role} is refused a sub-page of ${href}`);
      }
    });
  }
  it("every role's home page is allowed for it (no redirect loop)", () => {
    for (const role of ROLES) assert.ok(isPathAllowedForRole(role, HOME_BY_ROLE[role] ?? "/dashboard"), role);
  });
});

describe("route access: restricted pages turn the wrong role away", () => {
  it("admin-only pages", () => {
    for (const p of ["/dashboard/sources", "/dashboard/whatsapp/cloud-config", "/dashboard/whatsapp/campaigns/new"]) assert.deepEqual(who(p), ["ADMIN"], p);
  });
  it("account and recruitment management: Admin + HR; applications also Recruiter", () => {
    for (const p of ["/dashboard/staff", "/dashboard/groups", "/dashboard/recruiters", "/dashboard/jobs", "/dashboard/jobs/abc"]) assert.deepEqual(who(p), ["ADMIN", "HR"], p);
    assert.deepEqual(who("/dashboard/applications"), ["ADMIN", "HR", "RECRUITER"]);
    assert.deepEqual(who("/dashboard/applications/abc"), ["ADMIN", "HR", "RECRUITER"]);
  });
  it("manager pages", () => {
    assert.deepEqual(who("/dashboard/team"), ["MANAGER"]);
    assert.deepEqual(who("/dashboard/virtual-numbers"), ["ADMIN", "MANAGER"]);
    assert.deepEqual(who("/dashboard/shiprocket"), ["ADMIN", "MANAGER"]);
    assert.deepEqual(who("/dashboard/reconciliation"), ["ADMIN", "MANAGER"]);
    assert.deepEqual(who("/dashboard/whatsapp/campaigns"), ["ADMIN", "MANAGER"]);
    assert.deepEqual(who("/dashboard/whatsapp/status"), ["ADMIN", "MANAGER"]);
  });
  it("the salesperson list is the Manager's; one salesperson's report is Manager + Admin", () => {
    assert.deepEqual(who("/dashboard/salespersons"), ["MANAGER"]);
    assert.deepEqual(who("/dashboard/salespersons/"), ["MANAGER"], "a trailing slash is the same page");
    assert.deepEqual(who("/dashboard/salespersons/abc"), ["ADMIN", "MANAGER"]);
  });
  it("lead, order and customer pages are not for HR or Recruiter", () => {
    for (const p of ["/dashboard/leads", "/dashboard/leads/abc", "/dashboard/customers", "/dashboard/orders", "/dashboard/orders/abc", "/dashboard/audit", "/dashboard/tickets", "/dashboard/offers", "/dashboard/whatsapp", "/dashboard/whatsapp/templates"]) {
      assert.deepEqual(who(p), ["ADMIN", "MANAGER", "SALESPERSON"], p);
    }
  });
  it("abandoned leads: HR may open the list (the API allows it), Recruiter may not", () => {
    assert.deepEqual(who("/dashboard/abandoned-leads"), ["ADMIN", "MANAGER", "HR", "SALESPERSON"]);
  });
});

describe("route access: unlisted pages stay open and look-alike names do not match", () => {
  it("pages with their own guard or open to everyone are not restricted here", () => {
    for (const p of ["/dashboard", "/dashboard/profile", "/dashboard/users", "/dashboard/segments", "/dashboard/reports", "/dashboard/my-orders", "/dashboard/orders-dashboard", "/dashboard/orders-sync", "/dashboard/something-new"]) {
      assert.deepEqual(who(p), ROLES, p);
    }
  });
  it("matching is on whole path segments", () => {
    assert.deepEqual(who("/dashboard/leadsxyz"), ROLES);
    assert.deepEqual(who("/dashboard/jobsite"), ROLES);
    assert.deepEqual(who("/dashboard/orders-dashboard"), ROLES, "not caught by the /dashboard/orders rule");
  });
  it("a missing role is refused on a restricted page and allowed on an open one", () => {
    assert.equal(isPathAllowedForRole(undefined, "/dashboard/leads"), false);
    assert.equal(isPathAllowedForRole(undefined, "/dashboard"), true);
  });
  it("the table has no duplicate (path, exact) rules", () => {
    const keys = ROUTE_RULES.map((r) => `${r.path}|${r.exact ? "exact" : "prefix"}`);
    assert.equal(new Set(keys).size, keys.length);
  });
});
