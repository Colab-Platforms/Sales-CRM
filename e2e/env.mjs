// Defaults for a local e2e run, so nobody has to set environment variables by hand. Anything already set in the shell wins (the guard in
// playwright.config.ts still refuses a DATABASE_URL that is not the isolated test database). Ports differ from the usual dev ports (3000/5000)
// on purpose: an e2e run must never reuse a dev server that points at a real database.
process.env.DATABASE_URL ??= "postgresql://postgres@127.0.0.1:5544/crm_iso";
process.env.JWT_SECRET ??= "e2e-throwaway-secret";
process.env.E2E_FRONTEND_URL ??= "http://localhost:3100";
process.env.E2E_API_URL ??= "http://localhost:5100/api";
