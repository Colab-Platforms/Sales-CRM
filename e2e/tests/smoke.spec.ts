import { expect, test, type Page } from "@playwright/test";
import { PASSWORD, ROLES, usernameFor, type E2ERole } from "../users";

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: /sign in|log in|login/i }).click();
}

test.describe("sign-in", () => {
  test("login page renders", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: /Avance Sales CRM/i })).toBeVisible();
    await expect(page.locator("#username")).toBeVisible();
    await expect(page.locator("#password")).toBeVisible();
  });

  test("wrong password stays on /login and shows an error", async ({ page }) => {
    await signIn(page, usernameFor("ADMIN"), "definitely-wrong");
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByText(/invalid|incorrect|wrong|failed/i).first()).toBeVisible();
  });

  test("a signed-out visitor is sent to /login from a dashboard URL", async ({ page }) => {
    await page.goto("/dashboard/leads");
    await expect(page).toHaveURL(/\/login/);
  });

  for (const role of ROLES) {
    test(`${role} signs in and lands on the dashboard`, async ({ page }) => {
      await signIn(page, usernameFor(role as E2ERole), PASSWORD);
      await expect(page).toHaveURL(/\/dashboard/);
    });
  }
});
