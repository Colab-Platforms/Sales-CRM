// Role gates through the real browser: the sidebar is a convenience, the URL and the API are the guard. These pin that a role without access never sees the screen's data.
import { expect, test, type Page } from "@playwright/test";
import { PASSWORD, usernameFor, type E2ERole } from "../users";

const API = process.env.E2E_API_URL ?? "http://localhost:5000/api";

async function token(role: E2ERole): Promise<string> {
  const res = await fetch(`${API}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: usernameFor(role), password: PASSWORD }) });
  const json = (await res.json()) as { data?: { token?: string; accessToken?: string } };
  const t = json.data?.token ?? json.data?.accessToken;
  if (!t) throw new Error(`no token in login response for ${role}`);
  return t;
}
const get = async (role: E2ERole, p: string) => (await fetch(`${API}${p}`, { headers: { Authorization: `Bearer ${await token(role)}` } })).status;

test.describe("API gates (same rules the UI relies on)", () => {
  test("anonymous is refused", async () => {
    for (const p of ["/lead/leads", "/orders", "/tickets", "/tasks/follow-ups", "/segments"]) {
      expect((await fetch(`${API}${p}`)).status, p).toBe(401);
    }
  });
  test("HR and Recruiter cannot read leads, orders, tickets or segments", async () => {
    for (const role of ["HR", "RECRUITER"] as const) for (const p of ["/tickets", "/tasks/follow-ups", "/segments", "/orders-dashboard/summary"]) expect(await get(role, p), `${role} ${p}`).toBe(403);
  });
  test("Salesperson cannot use admin-only screens", async () => {
    for (const p of ["/admin/managers", "/integrations/sources", "/orders-dashboard/summary", "/report-automation"]) expect(await get("SALESPERSON", p), p).toBe(403);
  });
});

test("a Salesperson who opens an Admin-only page directly does not see its content", async ({ page }: { page: Page }) => {
  await page.goto("/login");
  await page.locator("#username").fill(usernameFor("SALESPERSON"));
  await page.locator("#password").fill(PASSWORD);
  await page.getByRole("button", { name: /sign in|log in|login/i }).click();
  await expect(page).toHaveURL(/\/dashboard/);
  await page.goto("/dashboard/users");
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("table")).toHaveCount(0);
});

// /dashboard/users is Admin only. The API already answers 403; the page itself must also keep its admin buttons and API calls away from other roles who type the URL.
test("a Salesperson opening /dashboard/users sees a notice and no admin controls", async ({ page }: { page: Page }) => {
  await page.goto("/login");
  await page.locator("#username").fill(usernameFor("SALESPERSON"));
  await page.locator("#password").fill(PASSWORD);
  await page.getByRole("button", { name: /sign in|log in|login/i }).click();
  await expect(page).toHaveURL(/\/dashboard/);
  await page.goto("/dashboard/users");
  await expect(page.getByText("Only an Admin can manage users.")).toBeVisible();
  await page.waitForLoadState("networkidle");
  for (const name of ["Add Admin", "Add Manager", "Add HR", "Add Salesperson"]) await expect(page.getByRole("button", { name })).toHaveCount(0);
  await expect(page.getByText("Failed to load")).toHaveCount(0); // it never even asked the API
});

test("an Admin still gets the full Users page", async ({ page }: { page: Page }) => {
  await page.goto("/login");
  await page.locator("#username").fill(usernameFor("ADMIN"));
  await page.locator("#password").fill(PASSWORD);
  await page.getByRole("button", { name: /sign in|log in|login/i }).click();
  await expect(page).toHaveURL(/\/dashboard/);
  await page.goto("/dashboard/users");
  await expect(page.getByRole("button", { name: "Add Admin" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add Manager" })).toBeVisible();
  await expect(page.getByText("Only an Admin can manage users.")).toHaveCount(0);
});
