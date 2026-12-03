## What and why

<!-- One or two lines: what changed and why. -->

## Checklist

- [ ] **e2e test added or updated** for this change (`e2e/tests/journeys/…`), covering the happy path and the main failure. If not, say why: ______
- [ ] Changed who can use a page or route? Added the role check, updated `frontend/lib/route-access.ts` (dashboard pages) and reviewed the API access snapshot diff.
- [ ] Bug fix? The new test fails without the fix.
- [ ] Ran locally: `cd e2e && npm test`, `npm run typecheck` + `npm test` in `backend/`, `npm run lint` in `frontend/`.
- [ ] No real keys or real database used by tests.
