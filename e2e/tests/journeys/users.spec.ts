import { expect, test } from "@playwright/test";
import { loginAs, signIn, uid } from "../../helpers";

test.describe("journey: staff accounts (HR)", () => {
  test("HR adds a salesperson who can then sign in", async ({ page, browser }) => {
    const id = uid();
    const username = `e2e.sp.${id}`;
    const password = `Pw-${id}-ok`;
    await loginAs(page, "HR");
    await page.goto("/dashboard/staff");
    await page.getByRole("button", { name: "Add Salesperson" }).click();
    const dialog = page.getByRole("dialog");
    const submit = dialog.getByRole("button", { name: "Add Salesperson" });
    await expect(submit).toBeDisabled(); // no reporting manager chosen yet
    await dialog.locator("#staff-create-sp-name").fill(`E2E Sales ${id}`);
    await dialog.locator("#staff-create-sp-username").fill(username);
    await dialog.locator("#staff-create-sp-password").fill(password);
    await dialog.locator("#staff-create-sp-phone").fill("9876543210");
    await dialog.locator("#staff-create-sp-manager").selectOption({ label: "E2E MANAGER (e2e_manager)" });
    await submit.click();
    await expect(page.getByText("Salesperson added successfully.")).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: username })).toBeVisible();

    // the new account really works
    const context = await browser.newContext();
    const fresh = await context.newPage();
    await signIn(fresh, username, password);
    await expect(fresh).toHaveURL(/\/dashboard/);
    await expect(fresh.getByRole("link", { name: "My Leads" })).toBeVisible();
    await context.close();

    // and a wrong password for it is refused
    const context2 = await browser.newContext();
    const bad = await context2.newPage();
    await signIn(bad, username, "not-the-password");
    await expect(bad).toHaveURL(/\/login/);
    await context2.close();
  });

  test("the username rule is enforced (spaces are refused)", async ({ page }) => {
    await loginAs(page, "HR");
    await page.goto("/dashboard/staff");
    await page.getByRole("button", { name: "Add Salesperson" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#staff-create-sp-name").fill("Bad Username");
    await dialog.locator("#staff-create-sp-username").fill("has space");
    await dialog.locator("#staff-create-sp-password").fill("secret123");
    await dialog.locator("#staff-create-sp-phone").fill("9876543210");
    await dialog.locator("#staff-create-sp-manager").selectOption({ label: "E2E MANAGER (e2e_manager)" });
    await dialog.getByRole("button", { name: "Add Salesperson" }).click();
    await expect(dialog.getByText("Use 3-50 letters, numbers, dots, underscores or hyphens.")).toBeVisible();
  });
});
