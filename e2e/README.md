# End-to-end tests (Playwright)

A real browser signs in to a real (local) copy of the CRM and clicks through it, the way a user would. It catches what unit tests cannot: a button that does nothing, a page a role should not see, a flow that breaks halfway.

**Rule for every feature: ship an e2e test with it.** See [When you add a feature](#when-you-add-a-feature-do-this).

---

## 1. Run the tests (first time)

You need **Node 24** and **Docker** (Docker Desktop on Windows/macOS) running.

```bash
cd e2e
npm install
npm run e2e
```

That one command does everything: installs backend/frontend dependencies if missing, starts the test database in Docker, applies migrations, installs Chromium, starts the backend (port 5100) and frontend (port 3100) by itself, and runs all tests. The first run takes a few minutes; later runs about 2.

**Free ports first.** Nothing else may be using 3100, 5100, 5544 or 5545. Also stop your own `npm run dev` inside `frontend/` (Next allows one dev server per folder).

**VS Code?** Install the *Playwright Test* extension, open the repo root, run `npm run setup` once, then use the Testing panel. No editor settings needed.

### Day-to-day commands (run inside `e2e/`)

| Command | What it does |
|---|---|
| `npm test` | Run all tests (headless). |
| `npm run test:ui` | Playwright UI: pick tests, watch them run, time-travel through each step. Best for writing tests. |
| `npm run test:headed` | Run with a visible browser. |
| `npx playwright test tests/journeys/leads.spec.ts` | Run one file. |
| `npx playwright test -g "duplicate"` | Run tests whose name contains "duplicate". |
| `npm run report` | Open the HTML report of the last run. |
| `npm run setup` | Re-prepare only (Docker DB, migrations, browser). |
| `npm run stack:down` | Stop and delete the test database. |

After a failure, `test-results/` holds a screenshot and a trace (`npx playwright show-trace <trace.zip>`).

## 2. How it is wired (so nothing surprises you)

- **Test database.** `docker-compose.yml` runs Postgres on port 5544 plus the websocket proxy (5545) the app's Neon driver needs. It lives in memory and disappears on `stack:down`. **It is never your real database.** `playwright.config.ts` refuses to run if `DATABASE_URL` is not `…@127.0.0.1:5544/crm_iso`.
- **Defaults.** `env.mjs` sets the database URL, a throwaway `JWT_SECRET` and ports 3100/5100 when your shell sets nothing. These differ from the normal dev ports on purpose, so a test run can never reuse a dev server that points at real data.
- **Accounts.** `global-setup.ts` creates one user per role before the run: `e2e_admin`, `e2e_manager`, `e2e_hr`, `e2e_salesperson`, `e2e_recruiter` (password in `users.ts`, throw-away). The salesperson reports to the manager.
- **Already running your own servers?** Start them against the test DB and run `E2E_NO_SERVER=1 npm test` (PowerShell: `$env:E2E_NO_SERVER=1`). Backend needs `PORT=5100`, `FRONTEND_URL=http://localhost:3100` and `NODE_OPTIONS=--import <path-to>/e2e/neon-iso.preload.mjs`; frontend needs `NEXT_PUBLIC_BACKEND_URL=http://localhost:5100/api`.
- **External services** (WhatsApp, Cashfree, Shopify, Shiprocket, CallerDesk) must stay unset or mocked. Never put real keys in the e2e environment.

## 3. When you add a feature, do this

**Definition of done for any feature or bug fix that a user can see or an API role can reach:**

1. Add or extend an e2e test that covers the happy path **and** the main way it can go wrong (validation error, wrong role).
2. If you touched who can use something (a route, a page, a button), add the role check too: a role that must not have it gets refused.
3. `npm test` is green locally before you open the PR.
4. Tick the e2e box in the PR template. CI runs the same suite and blocks a red PR.

A bug fix needs a test that **fails without the fix**. That is how it stays fixed.

### Using Claude Code
Claude reads the root `CLAUDE.md`, which tells it to add or update an e2e test for every user-facing change and run `npm test` before saying the work is done. You can also say it directly: *"add an e2e journey for this feature and run it"*. Always read the generated test: check it asserts something a user would notice, not only that the page loaded.

## 4. Writing a test

Put it in `tests/journeys/<area>.spec.ts` (one file per area: leads, tickets, recruitment…). Copy a nearby file as a starting point.

```ts
import { expect, test } from "@playwright/test";
import { loginAs, newSession, uid } from "../../helpers";

test.describe("journey: coupons (admin)", () => {
  test("admin creates a coupon and it shows in the list", async ({ page }) => {
    const code = `E2E${uid()}`;                       // unique name: runs can repeat and run in parallel
    await loginAs(page, "ADMIN");                      // signs in as the seeded admin
    await page.goto("/dashboard/coupons");
    await page.getByRole("button", { name: "Add coupon" }).click();
    await page.getByLabel("Code").fill(code);
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText(code)).toBeVisible();  // assert what the USER sees
  });
});
```

Helpers in `helpers.ts`: `loginAs(page, role)`, `newSession(browser, role)` (a second, independent browser for cross-role flows such as salesperson raises → manager replies), `uid()`, `mobile()` (unique 10-digit number).

### Rules that keep the suite reliable
- **Make your own data** with `uid()` / `mobile()`. Never rely on another test's data or on row counts.
- **Assert what users see** (text, buttons, URL), not implementation details. Prefer `getByRole` / `getByLabel` / `getByText` over CSS selectors.
- **No fixed sleeps.** Use `await expect(...)` which waits and retries. Avoid `waitForTimeout`.
- **Cover roles.** A feature visible to one role should have a check that another role does not get it (UI redirect or API 403).
- **Keep it independent.** Each test must pass alone and in any order.
- **Redirects:** use `page.goto(url, { waitUntil: "commit" })` when the app redirects on load (see `role-redirects.spec.ts`).
- **Slow first page?** `next dev` compiles pages on first visit; the timeout is 90 s for that reason. Don't lower it.

### Pinning a known bug
If you find a bug you cannot fix now, write the test for the **correct** behaviour and mark it `test.fail()`. It passes while the bug exists and turns red the day someone fixes it; then delete the `test.fail()` line. Currently pinned:
- Manual "New Lead" accepts a duplicate mobile (imports dedupe; manual create does not).

## 5. What is covered today

- `smoke.spec.ts`: login page, wrong password, signed-out redirect, sign-in for all 5 roles.
- `access.spec.ts`: API role gates; the Users page for a Salesperson and an Admin.
- `journeys/leads`: create (validation, mobile-or-email rule), search, open detail.
- `journeys/segments`: create, duplicate refused, rename, deactivate, delete; non-admin notice.
- `journeys/tickets`: Salesperson raises, Manager triages and replies, Salesperson reopens and closes.
- `journeys/recruitment`: HR creates job and application, duplicate mobile refused, Recruiter sees only assigned.
- `journeys/users`: HR adds a Salesperson who can sign in; username rule.
- `journeys/dashboard`: Salesperson "All Leads / Pending for Calling" card opens the filtered leads list; Manager has no such card.
- `journeys/role-redirects`: a role typing a URL it must not use is sent to its home page (rules live in `frontend/lib/route-access.ts`).

**Not covered yet** (good first tasks): orders and payments, refunds, Shiprocket, WhatsApp, report automation, lead import/bulk assign/calling, dashboard numbers.

## 6. Other test layers (run these too)

| Where | Command | What |
|---|---|---|
| `backend/` | `npm run typecheck` | TypeScript across the API. |
| `backend/` | `npm test` | Unit tests incl. the **API access matrix**: every route's allowed roles are snapshotted. If you add or change a route, the test fails until you review and update `routes.access-matrix.snapshot.json` with `UPDATE_ACCESS_SNAPSHOT=1 npm test`. Read the diff: it is the security review. |
| `backend/` | `npm run test:db` | API tests against the real test DB (needs `npm run stack:up` in `e2e/` first, then set `DATABASE_URL=postgresql://postgres@127.0.0.1:5544/crm_iso`, `JWT_SECRET=x` and `NODE_OPTIONS=--import ../e2e/neon-iso.preload.mjs`). |
| `frontend/` | `npm run lint` | ESLint. |

CI (`.github/workflows/ci.yml`) runs all of these on every pull request.

## 7. Troubleshooting

| Symptom | Fix |
|---|---|
| `GUARD: set DATABASE_URL…` | Your shell has a `DATABASE_URL` that is not the test DB. Unset it (`Remove-Item Env:DATABASE_URL`). |
| `Docker is not running` | Start Docker Desktop. |
| `ports are not available` / `address already in use` | Something holds 5544, 5545, 3100 or 5100. Find it: `netstat -ano \| findstr :5545`. |
| Another `next dev` is running for this folder | Stop your own `npm run dev` in `frontend/`. |
| `e2e login failed for X` | Backend is not on the test DB. Check the backend output; do not point it at a real DB. |
| Tests time out only on the first visit of a page | Normal for `next dev`; rerun. |
| `dial tcp: missing address` in the proxy log | Use the repo's `neon-iso.preload.mjs` (it adds `?address=`); do not write your own. |
| VS Code Playwright extension shows all red | Run `npm run setup` once (it starts the Docker database), then reload the window. The extension needs no settings: `playwright.config.ts` loads `env.mjs` itself, and the extension starts the servers like `npm test` does. Remove any old `playwright.env` block from your `.vscode/settings.json`. |
