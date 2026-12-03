import { expect, test } from "@playwright/test";
import { loginAs } from "../../helpers";

test.describe("journey: salesperson dashboard", () => {
  test("the 'All Leads / Pending for Calling' card opens the leads list filtered to leads waiting for a call", async ({ page }) => {
    await loginAs(page, "SALESPERSON");
    const card = page.getByRole("link", { name: /All Leads, pending for calling/i });
    await expect(card).toBeVisible();
    await expect(card.getByText("Pending for Calling")).toBeVisible();
    await card.click();
    await expect(page).toHaveURL(/\/dashboard\/leads\?workingStatus=NEW$/);
    await expect(page.getByRole("heading", { name: "Leads" }).first()).toBeVisible();
    await expect(page.getByText("Failed to load")).toHaveCount(0);
  });

  test("a Manager's dashboard has no calling card", async ({ page }) => {
    await loginAs(page, "MANAGER");
    await expect(page.getByRole("link", { name: /All Leads, pending for calling/i })).toHaveCount(0);
  });
});
