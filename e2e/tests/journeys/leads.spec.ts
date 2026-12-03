import { expect, test } from "@playwright/test";
import { loginAs, mobile, uid } from "../../helpers";

test.describe("journey: leads", () => {
  test("admin creates a lead, finds it by search and opens its detail page", async ({ page }) => {
    const first = `Lead${uid()}`;
    const phone = mobile();
    await loginAs(page, "ADMIN");
    await page.goto("/dashboard/leads");
    await expect(page.getByRole("heading", { name: "All Leads" })).toBeVisible();

    await page.getByRole("button", { name: "New Lead" }).click();
    const dialog = page.getByRole("dialog");
    const submit = dialog.getByRole("button", { name: "Create Lead" });
    await expect(submit).toBeDisabled(); // nothing filled in yet
    await dialog.locator("#lead-first-name").fill(first);
    await expect(submit).toBeDisabled(); // a name alone is not enough: needs a mobile or an email
    await dialog.locator("#lead-last-name").fill("Journey");
    await dialog.locator("#lead-mobile").fill(phone);
    await dialog.locator("#lead-requirement").fill("Wants a demo");
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(page.getByText("Lead created successfully.")).toBeVisible();
    await expect(dialog).toBeHidden();

    await page.getByPlaceholder("Name, phone, email or lead number").fill(first);
    await page.getByRole("button", { name: "Search leads" }).click();
    const link = page.getByRole("link", { name: new RegExp(`${first}\\s+Journey`) });
    await expect(link).toBeVisible();

    await link.click();
    await expect(page).toHaveURL(/\/dashboard\/leads\/[0-9a-f-]{36}/);
    await expect(page.getByText(`${first} Journey`).first()).toBeVisible();
    await page.getByRole("link", { name: /Back to leads/i }).click();
    await expect(page).toHaveURL(/\/dashboard\/leads$/);
  });

  test("a lead with an email but no mobile can be created", async ({ page }) => {
    const first = `Mail${uid()}`;
    await loginAs(page, "ADMIN");
    await page.goto("/dashboard/leads");
    await page.getByRole("button", { name: "New Lead" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#lead-first-name").fill(first);
    await dialog.locator("#lead-email").fill(`${first.toLowerCase()}@example.com`);
    await dialog.getByRole("button", { name: "Create Lead" }).click();
    await expect(page.getByText("Lead created successfully.")).toBeVisible();
  });

  // KNOWN GAP: manual "New Lead" has no duplicate check (lead.service.ts createLead; normalizedMobile is indexed, not unique), unlike imports, which dedupe.
  // test.fail() = this passes while the gap exists and goes red the day duplicates are refused - then delete the test.fail() line.
  test("the same mobile number cannot be created twice", async ({ page }) => {
    test.fail(true, "manual lead creation accepts a duplicate mobile today");
    const phone = mobile();
    await loginAs(page, "ADMIN");
    await page.goto("/dashboard/leads");

    await page.getByRole("button", { name: "New Lead" }).click();
    let dialog = page.getByRole("dialog");
    await dialog.locator("#lead-first-name").fill(`Dup${uid()}`);
    await dialog.locator("#lead-mobile").fill(phone);
    await dialog.getByRole("button", { name: "Create Lead" }).click();
    await expect(page.getByText("Lead created successfully.")).toBeVisible();
    await expect(dialog).toBeHidden();

    await page.getByRole("button", { name: "New Lead" }).click();
    dialog = page.getByRole("dialog");
    await dialog.locator("#lead-first-name").fill(`Dup${uid()}`);
    await dialog.locator("#lead-mobile").fill(phone);
    await dialog.getByRole("button", { name: "Create Lead" }).click();
    // refused: the dialog stays open and shows the API's error
    await expect(dialog.locator("p.text-destructive")).toBeVisible();
    await expect(dialog).toBeVisible();
  });
});
