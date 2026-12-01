// Run with: ../backend/node_modules/.bin/tsx --test lib/demo.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEMO_ROLE_OPTIONS, demoUrl, isDemoPathAvailable, isDemoUser } from "./demo";

describe("demo routing helpers", () => {
  it("every demo request path is placed under /demo, once; absolute URLs are untouched", () => {
    assert.equal(demoUrl("/lead/leads"), "/demo/lead/leads");
    assert.equal(demoUrl("orders/live"), "/demo/orders/live");
    assert.equal(demoUrl("/demo/session/role"), "/demo/session/role");
    assert.equal(demoUrl("https://example.com/x"), "https://example.com/x");
  });
  it("only a user flagged demo is a demo user", () => {
    assert.equal(isDemoUser({ demo: true }), true);
    assert.equal(isDemoUser({}), false);
    assert.equal(isDemoUser(null), false);
  });
  it("there are four demo roles, HR included", () => {
    assert.deepEqual(DEMO_ROLE_OPTIONS.map((o) => o.value), ["ADMIN", "MANAGER", "HR", "SALESPERSON"]);
  });
  it("a URL is available when it is in the role's real menu AND has demo data; detail pages follow their list", () => {
    const hr = ["/dashboard/staff", "/dashboard/groups", "/dashboard/jobs", "/dashboard/recruiters"];
    assert.equal(isDemoPathAvailable("/dashboard/staff", hr), true);
    assert.equal(isDemoPathAvailable("/dashboard/jobs/abc", hr), true);
    assert.equal(isDemoPathAvailable("/dashboard/leads", hr), false, "not in HR's menu");
    assert.equal(isDemoPathAvailable("/dashboard/not-built-yet", ["/dashboard/not-built-yet"]), false, "in the menu but without demo data: the consistent message");
    assert.equal(isDemoPathAvailable("/dashboard/whatsapp/templates", ["/dashboard/whatsapp"]), true);
    assert.equal(isDemoPathAvailable("/dashboard/customers/abc", ["/dashboard/leads"]), true, "Customer 360 is reached from an order or a lead");
    assert.equal(isDemoPathAvailable("/dashboard/dashboardx", ["/dashboard"]), false);
    assert.equal(isDemoPathAvailable("/dashboard/", ["/dashboard"]), true);
    assert.equal(isDemoPathAvailable("/dashboard", hr), true, "HR has no dashboard of its own; the page redirects it to /dashboard/staff");
  });
});
