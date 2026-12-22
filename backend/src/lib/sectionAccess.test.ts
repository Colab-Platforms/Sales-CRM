// Team Lead access: the pure rules (which request a grant can widen) and the guarantees about what it can never reach. No database.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { apiPathOf, isSectionKey, parseSectionHeader, SECTION_KEYS, SECTIONS, sectionCatalog, sectionGrantingRequest } from "./sectionAccess.js";

const ask = (over: Partial<Parameters<typeof sectionGrantingRequest>[0]>) =>
  sectionGrantingRequest({ role: "SALESPERSON", granted: ["reports"], claimed: ["reports"], method: "GET", path: "/manager/analytics", ...over });

describe("sectionGrantingRequest", () => {
  it("a telecaller holding AND naming the section, reading one of its endpoints, is let through (and told which section)", () => {
    assert.equal(ask({}), "reports");
    assert.equal(ask({ path: "/manager/analytics/salespersons/3f2c" }), "reports");
    assert.equal(ask({ method: "HEAD" }), "reports");
    assert.equal(ask({ path: "/manager/analytics/" }), "reports", "a trailing slash is the same endpoint");
  });

  it("not granted -> no; granted but not named by the request -> no (a shared endpoint stays the telecaller's own)", () => {
    assert.equal(ask({ granted: [] }), null);
    assert.equal(ask({ granted: ["attendance"] }), null);
    assert.equal(ask({ claimed: [] }), null);
    assert.equal(ask({ claimed: ["attendance"] }), null, "naming a section they do not hold gets nothing");
    assert.equal(ask({ granted: ["attendance"], claimed: ["attendance"], path: "/attendance/records" }), "attendance");
  });

  it("a granted section never opens another section's endpoint", () => {
    assert.equal(ask({ path: "/attendance/team" }), null);
    assert.equal(ask({ path: "/orders-dashboard" }), null);
    assert.equal(ask({ granted: ["attendance-calendar"], claimed: ["attendance-calendar"], path: "/attendance/team" }), null, "the calendar is records only, not the live board");
  });

  it("only reads: any write on a granted endpoint is refused", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(ask({ method, path: "/manager/analytics" }), null, method);
  });

  it("only telecallers are widened: every other role is never touched", () => {
    for (const role of ["ADMIN", "MANAGER", "HR", "RECRUITER"]) assert.equal(ask({ role }), null, role);
  });

  it("the sensitive Admin surface can never be reached by any section, for any method", () => {
    const sensitive = [
      "/admin/salespersons", "/admin/salespersons/abc/password", "/admin/salespersons/abc/access", "/admin/access/sections", "/admin/managers/abc/password", "/admin/users/bulk-delete", "/admin/users/abc",
      "/admin/admins", "/admin/hr", "/admin/groups", "/auth/me", "/auth/login", "/integrations/shopify", "/whatsapp/cloud-config", "/coupons", "/segments", "/lead", "/lead/bulk-delete",
      "/orders", "/customers", "/audit", "/report-automation", "/health/db",
    ];
    const everything = SECTION_KEYS;
    for (const path of sensitive) for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      assert.equal(sectionGrantingRequest({ role: "SALESPERSON", granted: everything, claimed: everything, method, path }), null, `${method} ${path}`);
    }
  });

  it("a section's patterns are anchored: look-alike paths do not match", () => {
    assert.equal(ask({ path: "/manager/analytics-secret" }), null);
    assert.equal(ask({ path: "/x/manager/analytics" }), null);
    assert.equal(ask({ path: "/manager/analytics/salespersons/a/b" }), null);
    assert.equal(ask({ path: "/manager/salespersons/mine" }), null, "the manager-only team list is not part of Reports");
  });
});

describe("catalog", () => {
  it("every key is unique and lower-case, every section has a label, a page and at least one read endpoint", () => {
    assert.equal(new Set(SECTION_KEYS).size, SECTION_KEYS.length);
    for (const s of SECTIONS) {
      assert.match(s.key, /^[a-z][a-z-]*$/);
      assert.ok(s.label && s.description);
      assert.ok(s.href.startsWith("/dashboard"));
      assert.ok(s.api.length > 0);
    }
  });

  it("the catalog served to the Users screen lists exactly the enforced sections (nothing to hardcode)", () => {
    assert.deepEqual(sectionCatalog().map((s) => s.key), [...SECTION_KEYS]);
    assert.deepEqual(sectionCatalog().map((s) => s.key), ["dashboard", "reports", "attendance", "attendance-calendar", "orders-dashboard", "performance-matrix"]);
  });

  it("isSectionKey accepts catalog keys only", () => {
    assert.ok(isSectionKey("reports"));
    for (const bad of ["Reports", "users", "admin", "", "reports ", "__proto__"]) assert.equal(isSectionKey(bad), false, bad);
  });
});

describe("request helpers", () => {
  it("parseSectionHeader: comma list, trimmed, lower-cased, de-duplicated, bounded", () => {
    assert.deepEqual(parseSectionHeader(" Reports , dashboard,reports"), ["reports", "dashboard"]);
    assert.deepEqual(parseSectionHeader(undefined), []);
    assert.deepEqual(parseSectionHeader(["a", "b"]), ["a", "b"]);
    assert.equal(parseSectionHeader("a,b,c,d,e,f,g,h").length, 5);
  });

  it("apiPathOf drops the /api prefix and the query string, and nothing else", () => {
    assert.equal(apiPathOf("/api/manager/analytics?from=2026-01-01"), "/manager/analytics");
    assert.equal(apiPathOf("/api"), "/");
    assert.equal(apiPathOf("/apix/manager"), "/apix/manager");
  });
});
