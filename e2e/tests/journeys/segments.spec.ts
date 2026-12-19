import { expect, test } from "@playwright/test";
import { loginAs, uid } from "../../helpers";

test.describe("journey: segments", () => {
  test("admin creates, renames, deactivates and deletes a segment", async ({ page }) => {
    const name = `E2E Seg ${uid()}`;
    const renamed = `${name} v2`;
    await loginAs(page, "ADMIN");
    await page.goto("/dashboard/segments");
    await expect(page.getByRole("heading", { name: "Campaign Segments" })).toBeVisible();

    await page.locator("#segment-name").fill(name);
    await page.getByRole("button", { name: "Create segment" }).click();
    await expect(page.getByText("Segment created.")).toBeVisible();
    const row = page.getByTestId("segment-row").filter({ hasText: name });
    await expect(row).toBeVisible();
    await expect(row.getByText("Active", { exact: true })).toBeVisible();

    // a duplicate name (different case) is refused: still exactly one row
    await page.locator("#segment-name").fill(name.toUpperCase());
    await page.getByRole("button", { name: "Create segment" }).click();
    await expect(page.getByTestId("segment-row").filter({ hasText: new RegExp(name, "i") })).toHaveCount(1);

    await row.getByRole("button", { name: "Edit" }).click();
    // in edit mode the name is an input value, not text, so the text-based row locator no longer matches: use the page-level input
    await page.getByLabel("Segment name").fill(renamed);
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Segment updated.")).toBeVisible();
    const renamedRow = page.getByTestId("segment-row").filter({ hasText: renamed });
    await expect(renamedRow).toBeVisible();

    await renamedRow.getByRole("button", { name: "Deactivate" }).click();
    await expect(page.getByText("Segment deactivated.")).toBeVisible();
    await expect(renamedRow.getByText("Inactive", { exact: true })).toBeVisible();

    await renamedRow.getByRole("button", { name: "Delete" }).click();
    const confirm = page.getByRole("alertdialog");
    if (await confirm.isVisible().catch(() => false)) await confirm.getByRole("button", { name: /delete|confirm/i }).click();
    await expect(page.getByText("Segment deleted.")).toBeVisible();
    await expect(page.getByTestId("segment-row").filter({ hasText: renamed })).toHaveCount(0);
  });

  test("a non-admin sees the 'Only an Admin' notice and no create form", async ({ page }) => {
    await loginAs(page, "MANAGER");
    await page.goto("/dashboard/segments");
    await expect(page.getByText("Only an Admin can manage segments.")).toBeVisible();
    await expect(page.locator("#segment-name")).toHaveCount(0);
  });
});
