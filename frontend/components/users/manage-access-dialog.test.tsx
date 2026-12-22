// Run with: ../backend/node_modules/.bin/tsx --test components/users/manage-access-dialog.test.tsx
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { AccessChecklist, accessSummary, sameSections } from "./manage-access-dialog";
import type { AccessSection } from "@/lib/api-client/types/admin.types";

const catalog: AccessSection[] = [
  { key: "dashboard", label: "Dashboard", description: "Team-wide performance.", href: "/dashboard" },
  { key: "reports", label: "Reports", description: "Reports page.", href: "/dashboard/reports" },
  { key: "attendance", label: "Attendance", description: "Live board.", href: "/dashboard/attendance" },
];

describe("Manage Access checklist", () => {
  it("lists every section the server offers as its own checkbox, with its description", () => {
    const html = renderToStaticMarkup(<AccessChecklist catalog={catalog} selected={[]} onToggle={() => {}} />);
    for (const s of catalog) {
      assert.match(html, new RegExp(`data-testid="access-${s.key}"`));
      assert.ok(html.includes(s.label) && html.includes(s.description), s.key);
    }
    assert.equal((html.match(/type="checkbox"/g) ?? []).length, 3);
    assert.doesNotMatch(html, /checked=""/);
  });

  it("any combination: exactly the granted sections are ticked", () => {
    const html = renderToStaticMarkup(<AccessChecklist catalog={catalog} selected={["dashboard", "attendance"]} onToggle={() => {}} />);
    assert.match(html, /data-testid="access-dashboard"[^>]*checked=""|checked=""[^>]*data-testid="access-dashboard"/);
    assert.match(html, /data-testid="access-attendance"[^>]*checked=""|checked=""[^>]*data-testid="access-attendance"/);
    assert.equal((html.match(/checked=""/g) ?? []).length, 2);
  });

  it("is locked while saving", () => {
    assert.equal((renderToStaticMarkup(<AccessChecklist catalog={catalog} selected={[]} onToggle={() => {}} disabled />).match(/disabled=""/g) ?? []).length, 3);
  });
});

describe("current access profile", () => {
  it("reads as a standard telecaller with nothing, and as a Team Lead with the section names (server labels) otherwise", () => {
    assert.match(accessSummary([], catalog), /Standard telecaller/);
    assert.match(accessSummary(undefined, catalog), /Standard telecaller/);
    assert.equal(accessSummary(["reports", "attendance"], catalog), "Team Lead · Reports, Attendance");
    assert.equal(accessSummary(["reports", "retired-section"], catalog), "Team Lead · Reports, retired-section");
  });

  it("sameSections ignores order (so Save is disabled until something really changed)", () => {
    assert.ok(sameSections(["a", "b"], ["b", "a"]));
    assert.ok(sameSections([], []));
    assert.equal(sameSections(["a"], ["a", "b"]), false);
    assert.equal(sameSections(["a", "b"], ["a", "c"]), false);
  });
});
