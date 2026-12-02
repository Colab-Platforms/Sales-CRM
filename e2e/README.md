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

Status: written but not yet run end to end; the login-form selectors (`#username`, `#password`, button name) and the API token field are taken from the source, so the first run may need small adjustments.
