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

// KNOWN GAP (UI only; the API refuses with 403, so no data leaks): /dashboard/users has no role guard, so a Salesperson who types the URL sees the admin page chrome
// ("Add Admin", "Add Manager", ...). test.fail() = passes while that is true, goes red once the page is guarded - then delete the test.fail() line.
test("a Salesperson opening /dashboard/users sees no admin controls", async ({ page }: { page: Page }) => {
  test.fail(true, "users page renders its admin buttons for any signed-in role");
  await page.goto("/login");
  await page.locator("#username").fill(usernameFor("SALESPERSON"));
  await page.locator("#password").fill(PASSWORD);
  await page.getByRole("button", { name: /sign in|log in|login/i }).click();
  await expect(page).toHaveURL(/\/dashboard/);
  await page.goto("/dashboard/users");
  await expect(page.getByRole("heading", { name: "Users" }).first()).toBeVisible(); // the page really rendered before we assert on its contents
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("button", { name: "Add Admin" })).toHaveCount(0);
  await expect(page.getByText("e2e_admin")).toHaveCount(0);
});
