// Run with: ../backend/node_modules/.bin/tsx --test lib/section-access.test.ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NAV_BY_ROLE } from "../components/app-sidebar";
import { SECTION_ROUTES, canOpenPath, hasSection, reportRole, sectionHeaderValue, sectionsForPath, teamLeadNavItems } from "./section-access";

const yash = (...sectionAccess: string[]) => ({ role: "SALESPERSON", sectionAccess });
const adminHrefs = NAV_BY_ROLE.ADMIN.flatMap((s) => s.items.map((i) => i.href));

describe("Team Lead sections (app side)", () => {
  it("are exactly the sections the server enforces, and each is a real page of the Admin sidebar (nothing guessed)", () => {
    assert.deepEqual(SECTION_ROUTES.map((s) => s.key), ["dashboard", "reports", "attendance", "attendance-calendar", "orders-dashboard", "performance-matrix"]);
    for (const s of SECTION_ROUTES) assert.ok(adminHrefs.includes(s.href), `${s.key}: ${s.href} is in the Admin sidebar`);
  });

  it("sidebar: Dashboard and Reports granted -> Reports is added (Dashboard is every telecaller's already); nothing is added without a grant", () => {
    const items = teamLeadNavItems(yash("dashboard", "reports"), NAV_BY_ROLE.ADMIN);
    assert.deepEqual(items.map((i) => i.title), ["Reports"]);
    assert.deepEqual(teamLeadNavItems(yash(), NAV_BY_ROLE.ADMIN), []);
    assert.deepEqual(teamLeadNavItems({ role: "SALESPERSON" }, NAV_BY_ROLE.ADMIN), []);
  });

  it("sidebar: any combination shows exactly the granted pages, with the Admin sidebar's own titles, in the Admin order", () => {
    const all = teamLeadNavItems(yash(...SECTION_ROUTES.map((s) => s.key)), NAV_BY_ROLE.ADMIN).map((i) => i.title);
    assert.deepEqual(all, ["Reports", "Attendance", "Attendance Calendar", "Orders Dashboard", "Performance Matrix"]);
    assert.deepEqual(teamLeadNavItems(yash("attendance-calendar", "performance-matrix"), NAV_BY_ROLE.ADMIN).map((i) => i.title), ["Attendance Calendar", "Performance Matrix"]);
  });

  it("sidebar: other roles never get extra entries, whatever the field says", () => {
    for (const role of ["ADMIN", "MANAGER", "HR", "RECRUITER"]) assert.deepEqual(teamLeadNavItems({ role, sectionAccess: ["reports"] }, NAV_BY_ROLE.ADMIN), [], role);
  });

  it("pages: a telecaller may open a granted page and is turned away from an ungranted one; his own pages are always open", () => {
    const u = yash("reports", "attendance");
    assert.equal(canOpenPath(u, "/dashboard/reports"), true);
    assert.equal(canOpenPath(u, "/dashboard/attendance"), true);
    assert.equal(canOpenPath(u, "/dashboard/attendance/calendar"), false, "the calendar is its own section, not part of Attendance");
    assert.equal(canOpenPath(u, "/dashboard/orders-dashboard"), false);
    assert.equal(canOpenPath(u, "/dashboard/performance-matrix"), false);
    for (const own of ["/dashboard", "/dashboard/my-attendance", "/dashboard/leads", "/dashboard/orders", "/dashboard/my-orders", "/dashboard/tickets"]) assert.equal(canOpenPath(yash(), own), true, own);
    assert.equal(canOpenPath(yash(), "/dashboard/reports"), false);
  });

  it("pages: the salesperson drill-down opens with Reports or Dashboard, not with an unrelated section", () => {
    assert.equal(canOpenPath(yash("reports"), "/dashboard/salespersons/abc"), true);
    assert.equal(canOpenPath(yash("dashboard"), "/dashboard/salespersons/abc"), true);
    assert.equal(canOpenPath(yash("attendance"), "/dashboard/salespersons/abc"), false);
    assert.equal(canOpenPath(yash(), "/dashboard/salespersons/abc"), false);
  });

  it("pages: other roles are not judged here", () => {
    for (const role of ["ADMIN", "MANAGER", "HR", "RECRUITER"]) assert.equal(canOpenPath({ role }, "/dashboard/reports"), true, role);
  });

  it("request header: names only the granted sections of the page being viewed, so a telecaller's own calls stay his own", () => {
    const u = yash("reports", "attendance", "dashboard");
    assert.equal(sectionHeaderValue(u, "/dashboard/reports"), "reports");
    assert.equal(sectionHeaderValue(u, "/dashboard/attendance"), "attendance");
    assert.equal(sectionHeaderValue(u, "/dashboard"), "dashboard");
    assert.equal(sectionHeaderValue(u, "/dashboard/salespersons/x"), "dashboard,reports");
    assert.equal(sectionHeaderValue(u, "/dashboard/my-attendance"), undefined, "My Attendance is his own");
    assert.equal(sectionHeaderValue(u, "/dashboard/leads"), undefined);
    assert.equal(sectionHeaderValue(u, "/dashboard/attendance/calendar"), undefined, "calendar not granted: the Attendance board's section is not named on it");
    assert.equal(sectionHeaderValue(yash(), "/dashboard/reports"), undefined);
    assert.equal(sectionHeaderValue({ role: "ADMIN", sectionAccess: ["reports"] }, "/dashboard/reports"), undefined);
    assert.equal(sectionHeaderValue(null, "/dashboard/reports"), undefined);
  });

  it("sectionsForPath keeps the sections apart (attendance board vs calendar, dashboard home vs its drill-down)", () => {
    assert.deepEqual(sectionsForPath("/dashboard"), ["dashboard"]);
    assert.deepEqual(sectionsForPath("/dashboard/attendance"), ["attendance"]);
    assert.deepEqual(sectionsForPath("/dashboard/attendance/calendar"), ["attendance-calendar"]);
    assert.deepEqual(sectionsForPath("/dashboard/my-attendance"), []);
    assert.deepEqual(sectionsForPath("/dashboard/leads"), []);
  });

  it("report role: Admin and Manager as themselves; a telecaller as ADMIN only for a section he holds; everyone else none", () => {
    assert.equal(reportRole({ role: "ADMIN" }, "reports"), "ADMIN");
    assert.equal(reportRole({ role: "MANAGER" }, "reports"), "MANAGER");
    assert.equal(reportRole(yash("reports"), "reports"), "ADMIN");
    assert.equal(reportRole(yash("reports"), "attendance"), null);
    assert.equal(reportRole(yash("reports")), null);
    assert.equal(reportRole({ role: "HR", sectionAccess: ["reports"] }, "reports"), null);
    assert.equal(reportRole(null, "reports"), null);
    assert.equal(hasSection({ role: "MANAGER", sectionAccess: ["reports"] }, "reports"), false);
  });
});
