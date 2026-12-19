// Typing a URL a role does not use must not open the page shell: dashboard/layout.tsx sends the role to its home page (lib/route-access.ts).
import { expect, test } from "@playwright/test";
import { loginAs } from "../../helpers";
import type { E2ERole } from "../../users";

// [role, a page that role must be turned away from, where it should land]
const DENIED: [E2ERole, string, RegExp][] = [
  ["SALESPERSON", "/dashboard/staff", /\/dashboard$/],
  ["SALESPERSON", "/dashboard/groups", /\/dashboard$/],
  ["SALESPERSON", "/dashboard/jobs", /\/dashboard$/],
  ["SALESPERSON", "/dashboard/sources", /\/dashboard$/],
  ["SALESPERSON", "/dashboard/virtual-numbers", /\/dashboard$/],
  ["SALESPERSON", "/dashboard/whatsapp/cloud-config", /\/dashboard$/],
  ["MANAGER", "/dashboard/sources", /\/dashboard$/],
  ["MANAGER", "/dashboard/staff", /\/dashboard$/],
  ["MANAGER", "/dashboard/whatsapp/campaigns/new", /\/dashboard$/],
  ["ADMIN", "/dashboard/team", /\/dashboard$/],
  ["HR", "/dashboard/leads", /\/dashboard\/staff$/],
  ["HR", "/dashboard/orders", /\/dashboard\/staff$/],
  ["HR", "/dashboard/tickets", /\/dashboard\/staff$/],
  ["RECRUITER", "/dashboard/staff", /\/dashboard\/applications$/],
  ["RECRUITER", "/dashboard/jobs", /\/dashboard\/applications$/],
  ["RECRUITER", "/dashboard/leads", /\/dashboard\/applications$/],
];

test.describe("journey: a role is turned away from pages it does not use", () => {
  for (const [role, path, lands] of DENIED) {
    test(`${role} opening ${path} lands on ${lands.source.replace(/\\/g, "")}`, async ({ page }) => {
      await loginAs(page, role);
      // the app redirects client-side while the page is still loading, which can abort a goto that waits for "load": wait only for the response, then assert where we end up
      await page.goto(path, { waitUntil: "commit" });
      await expect(page).toHaveURL(lands);
    });
  }

  test("a role keeps access to the pages it does use", async ({ page }) => {
    await loginAs(page, "HR");
    await page.goto("/dashboard/jobs");
    await expect(page).toHaveURL(/\/dashboard\/jobs$/);
    await expect(page.getByRole("heading", { name: "Jobs" })).toBeVisible();
    await page.goto("/dashboard/groups");
    await expect(page).toHaveURL(/\/dashboard\/groups$/);
  });

  test("Admin keeps the Sources page and a Manager keeps the Virtual Numbers page", async ({ page, browser }) => {
    await loginAs(page, "ADMIN");
    await page.goto("/dashboard/sources");
    await expect(page).toHaveURL(/\/dashboard\/sources$/);
    const ctx = await browser.newContext();
    const mgr = await ctx.newPage();
    await loginAs(mgr, "MANAGER");
    await mgr.goto("/dashboard/virtual-numbers");
    await expect(mgr).toHaveURL(/\/dashboard\/virtual-numbers$/);
    await ctx.close();
  });
});
