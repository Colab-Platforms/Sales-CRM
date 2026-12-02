# E2E smoke tests (Playwright)

Runs a real browser against a LOCAL backend + frontend wired to the **isolated** test database (`crm_iso`, port 5544). It refuses to start against anything else.

```bash
# one-time
cd e2e && npm install && npx playwright install chromium

# every run (isolated Postgres + its websocket proxy on 5545 must be up)
export DATABASE_URL=postgresql://postgres@127.0.0.1:5544/crm_iso
export JWT_SECRET=anything
npm test                 # starts backend + frontend if they are not already running
E2E_NO_SERVER=1 npm test # you already started them yourself
```

`global-setup.ts` creates `e2e_admin`, `e2e_manager`, `e2e_hr`, `e2e_salesperson`, `e2e_recruiter` (password in `users.ts`, throw-away, isolated DB only).
Add flows as new files in `tests/`. External services (WhatsApp, Cashfree, Shopify, Shiprocket) must stay mocked/unset - never put real keys in the e2e environment.

## What is covered
- `tests/smoke.spec.ts`: login page, wrong password, signed-out redirect, sign-in for each of the 5 roles.
- `tests/access.spec.ts`: API role gates, plus the UI behaviour of `/dashboard/users` for a Salesperson.
- `tests/journeys/`: real user flows, one file per area:
  - `leads`: create (validation, mobile/email rule), search, open detail.
  - `segments`: create, duplicate refused, rename, deactivate, delete; non-admin notice.
  - `tickets`: Salesperson raises, Manager triages and replies, Salesperson reopens and closes (two browser sessions).
  - `recruitment`: HR creates a job and an application, duplicate mobile refused, Recruiter cannot see an unassigned one.
  - `users`: HR adds a Salesperson who can then sign in; username rule.

Shared helpers are in `helpers.ts` (`loginAs`, `newSession` for a second role, `uid`, `mobile`). Every test makes its own uniquely named data, so runs can repeat and run in parallel.

## Known gaps pinned with `test.fail()`
A `test.fail()` test passes while the gap exists and turns red when someone fixes it; then delete its `test.fail()` line.
- Manual "New Lead" accepts a duplicate mobile (imports dedupe; manual create does not).
- `/dashboard/users` renders its admin buttons for any signed-in role (the API still returns 403, so no data leaks).
