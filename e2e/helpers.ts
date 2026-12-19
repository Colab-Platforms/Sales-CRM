import { expect, type Browser, type Page } from "@playwright/test";
import { PASSWORD, usernameFor, type E2ERole } from "./users";

/** Short unique suffix so parallel tests and repeated runs never collide on names, mobiles or usernames. */
export const uid = () => Math.random().toString(36).slice(2, 8);
/** A 10-digit mobile that is unique per call (starts with 9). */
export const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

export async function signIn(page: Page, username: string, password = PASSWORD) {
  await page.goto("/login");
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: /sign in|log in|login/i }).click();
}

/** Sign in as one of the seeded e2e accounts and wait until the app has left /login. */
export async function loginAs(page: Page, role: E2ERole) {
  await signIn(page, usernameFor(role));
  await expect(page).toHaveURL(/\/dashboard/);
}

/** A second, independent browser session (its own cookies/storage) for cross-role journeys. */
export async function newSession(browser: Browser, role: E2ERole): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await loginAs(page, role);
  return page;
}
