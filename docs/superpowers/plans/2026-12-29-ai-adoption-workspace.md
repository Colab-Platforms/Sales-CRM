# AI Adoption Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One login, `AI_ADAPTION`, that uses the same CRM screens on its own `ai_adoption` tables, sharing the existing WhatsApp number.

**Architecture:** An `AsyncLocalStorage` context records which side (`main` or `ai_adoption`) a request or job belongs to. `lib/prisma.ts` keeps exporting `prisma`, now a proxy that forwards to that side's client. Incoming WhatsApp events are assigned to a side one message at a time.

**Tech Stack:** Express 5, TypeScript (ESM), Prisma 7 with the Neon adapter, Postgres, Next.js 16, `node:test` through `tsx`, Docker Postgres 17 for local databases.

**Spec:** `docs/superpowers/specs/2026-12-28-ai-adoption-workspace-design.md`

## Global Constraints

- `AI_ADOPTION_DATABASE_URL` unset means the feature is fully off and the main CRM behaves as it does today. The one exception is Task 7 (STOP), which applies to both sides.
- The main CRM must start and work when the AI Adoption database is unreachable or behind on migrations.
- Schema name `ai_adoption`; restricted database role `ai_adoption_app`; username stored as `ai_adaption`.
- The password and connection strings never go into the repo, logs or test files.
- Never run anything against the database in `backend/.env`. Tests use the Docker Postgres on `127.0.0.1:5544` (container `crm-ai-adoption-test-pg`).
- Existing database-test guards (`127.0.0.1:5544/crm_iso`) stay as they are.
- Work on branch `feature/ai-adoption`. Leave the untracked `google-sheets-lead-assign` file alone.
- Before changing frontend code, read the relevant guide in `frontend/node_modules/next/dist/docs/` (required by `frontend/AGENTS.md`).

## Review Focus

1. **The AI Adoption database is down when the server starts:** main login, leads and inbox still work. (Task 2)
2. **Meta refused AI Adoption's message, then the person writes in:** the reply goes to the main CRM, because they never received the AI Adoption message. (Task 4)
3. **The same phone is stored as `+91…`, `91…` or 10 digits:** the reply reaches the same side for every format. (Task 4)
4. **The server restarts during an AI Adoption import or bulk send:** it resumes on the AI Adoption side and nobody is messaged twice. (Task 5)
5. **Someone signs out of the main CRM and into AI Adoption in the same browser:** no main CRM data remains on screen. (Task 6)

## File Structure

| File | Responsibility |
|---|---|
| `backend/src/modules/workspace/workspace.context.ts` | Current side. Imports nothing from the app |
| `backend/src/modules/workspace/workspace.clients.ts` | One Prisma client per side; on/off state |
| `backend/src/modules/workspace/workspace.startup.ts` | Health check that turns AI Adoption on |
| `backend/src/modules/workspace/workspace.access.ts` | API allow-list and guard |
| `backend/src/modules/workspace/workspace.users.ts` | Finds which side a username or refresh token belongs to |
| `backend/src/modules/workspace/workspace.whatsapp-router.ts` | Side of each incoming message and receipt |
| `backend/src/modules/workspace/workspace.jobs.ts` | Runs a job once per side |
| `backend/src/modules/workspace/workspace.testkit.ts` | A throwaway Docker Postgres database holding both table sets |
| `backend/src/scripts/ai-adoption-setup.ts` | Creates the schema, role, tables and login |
| `frontend/lib/workspace.ts` | What the AI Adoption login sees |

New tests that need a database are named `*.workspace-test.ts`. Run them with `npm run test:workspace`, which is `tsx --test "src/**/*.workspace-test.ts"`.

---

### Task 1: Two table sets behind one `prisma`

**Files:**
- Create: `workspace.context.ts`, `workspace.clients.ts`, `workspace.testkit.ts`, `workspace.isolation.workspace-test.ts` (all in `backend/src/modules/workspace/`)
- Modify: `backend/src/lib/prisma.ts`, `backend/src/utils/logger.ts`, `backend/src/middlewares/upload.ts`, `backend/src/modules/orders/abandoned.dashboard.canonical.ts:127`, `backend/package.json`

**Interfaces (produces):**
```ts
// workspace.context.ts
export type Workspace = "main" | "ai_adoption";
export function currentWorkspace(): Workspace;                  // "main" when nothing is set
export function isAiAdoption(): boolean;
export function runInWorkspace<T>(workspace: Workspace, work: () => T): T;
export function keepWorkspace(handler: RequestHandler): RequestHandler; // next() continues on the caller's side
// workspace.clients.ts
export function clientFor(workspace: Workspace): PrismaClient;  // throws ApiError 503 if ai_adoption is off
export function isAiAdoptionEnabled(): boolean;
export function setAiAdoptionClient(client: PrismaClient | null): void; // null = off
export function createDatabaseClient(url: string, options?: { schema?: string; max?: number }): PrismaClient;
// workspace.testkit.ts
export async function startWorkspaceDatabase(): Promise<{ adminUrl: string; mainUrl: string; aiUrl: string; stop(): Promise<void> }>;
```

- [ ] **Step 1: Create the branch.** `git switch -c feature/ai-adoption`

- [ ] **Step 2: Write `workspace.testkit.ts`.** Each test file gets its own database, `crm_ws_<random>`, on `127.0.0.1:5544`, dropped when it finishes. It refuses any other host or port. Set the environment before importing app code, as `sandbox/lpl-local.mts:24-45` does (`NODE_ENV=test`, `LPL_LOCAL_DB=true`). Build tables with `prisma migrate diff --from-empty --to-schema prisma/schema --script`, cached in the OS temp folder by schema hash, once in `public` and once in `ai_adoption`. The AI side connects as a restricted role that can use only `ai_adoption`, with its default `search_path` set to it.

- [ ] **Step 3: Write the failing tests**

```ts
it("keeps typed, raw and transaction queries on their own side", async () => {
  await runInWorkspace("ai_adoption", () => prisma.user.create({ data: { name: "AI", username: "ai_adaption", role: "ADMIN" } }));
  const raw = (ws: Workspace) => runInWorkspace(ws, async () => (await prisma.$queryRaw<{ c: number }[]>`SELECT count(*)::int c FROM users`)[0]!.c);
  assert.equal(await prisma.user.count(), 0);
  assert.equal(await raw("main"), 0);
  assert.equal(await raw("ai_adoption"), 1);
  await runInWorkspace("ai_adoption", () => prisma.$transaction((tx) => tx.user.create({ data: { name: "T", username: "in_tx", role: "MANAGER" } })));
  assert.equal(await raw("ai_adoption"), 2);
  assert.equal(await raw("main"), 0);
});
it("keeps the side after a multipart upload", async () => {
  // Express app: middleware runs next() inside runInWorkspace("ai_adoption"), then leadImportUpload.single("file"), then returns currentWorkspace()
  assert.equal(await postFile(app, "leads.csv", "name,mobile\nA,9876543210\n"), "ai_adoption");
});
it("does not share the duplicate-checkout cache between sides", async () => {
  // one duplicate checkout pair in main, none in ai_adoption; both sides use the shared `prisma` export and the same start date
  assert.equal((await runInWorkspace("main", () => cachedDuplicateCheckoutIds(prisma, from))).length, 1);
  assert.equal((await runInWorkspace("ai_adoption", () => cachedDuplicateCheckoutIds(prisma, from))).length, 0);
});
it("refuses ai_adoption queries while the feature is off", async () => {
  setAiAdoptionClient(null);
  await assert.rejects(async () => runInWorkspace("ai_adoption", () => prisma.user.count()), /AI Adoption is not available/);
});
```

- [ ] **Step 4: Run them.** `npm run test:workspace`. Expected: FAIL (modules missing).

- [ ] **Step 5: Implement.**
  - `prisma` becomes a `Proxy` whose `get` reads from `clientFor(currentWorkspace())` and binds functions to that client.
  - Move client creation from `lib/prisma.ts` to `createDatabaseClient` unchanged, including the loopback check and `tagDatabaseErrors`. The AI client passes `{ schema: "ai_adoption" }` to the adapter and uses `max: 5`.
  - `upload.ts`: wrap what `.single()` returns with `keepWorkspace` for all three uploaders.
  - The duplicate cache is keyed by `db`, which is now the same proxy on both sides. When `db` is the shared proxy, key it by `clientFor(currentWorkspace())`.
  - `logger`: add `[ai_adoption]` after the level on that side; main lines stay the same.

- [ ] **Step 6: Run and check.** `npm run test:workspace` and `npx tsc --noEmit`. Expected: PASS, no type errors.

- [ ] **Step 7: Commit.** `feat(workspace): route database access by side`

---

### Task 2: Create the tables, and turn on safely

**Files:**
- Create: `backend/src/scripts/ai-adoption-setup.ts`, `workspace.startup.ts`, `workspace.startup.workspace-test.ts`
- Modify: `backend/src/server.ts`, `backend/prisma.config.ts`, `backend/package.json`, `backend/.gitignore`, `backend/.env.example`

**Interfaces:**
- Consumes: `createDatabaseClient`, `setAiAdoptionClient`
- Produces:
```ts
export type AiAdoptionHealth = { ok: true } | { ok: false; reason: string };
export async function checkAiAdoption(main: PrismaClient, ai: PrismaClient): Promise<AiAdoptionHealth>;
export async function startAiAdoption(env?: NodeJS.ProcessEnv): Promise<void>; // never throws
export function setupSql(input: { tablesSql: string; seedSql: string; rolePassword: string }): string[]; // ordered statements
```

- [ ] **Step 1: Write the failing tests**

```ts
it("stays off, and main keeps working, when the AI database is unreachable", async () => {
  await startAiAdoption({ AI_ADOPTION_DATABASE_URL: "postgresql://x:y@127.0.0.1:1/none" });
  assert.equal(isAiAdoptionEnabled(), false);
  assert.equal(await prisma.user.count(), 0);
});
it("reports missing migrations", async () => {
  // main's _prisma_migrations has "20990101000000_new"; the AI copy does not
  assert.deepEqual(await checkAiAdoption(main, ai), { ok: false, reason: "AI Adoption is missing migrations: 20990101000000_new" });
});
it("refuses a connection that can read the main tables", async () => {
  // the AI database also has a readable public.users
  assert.match(reasonOf(await checkAiAdoption(main, ai)), /can read the main CRM's tables/);
});
it("setupSql never changes an existing public table", () => {
  for (const s of setupSql(input)) assert.doesNotMatch(s, /\b(DROP|TRUNCATE|DELETE FROM|UPDATE|ALTER TABLE)\b[^;]*\bpublic\b/i);
});
```

- [ ] **Step 2: Run them.** Expected: FAIL.

- [ ] **Step 3: Implement the startup check.** It confirms that `current_schema()` is `ai_adoption`, that `public.users` is absent or not readable, and that every finished migration in main exists on the AI side. `server.ts` calls `startAiAdoption()` before `app.listen`, with a 15 s limit. When the variable is set but the check fails, it logs the reason and tries again every 60 s.

- [ ] **Step 4: Implement the setup script.** `npm run ai-adoption:setup -- [--apply]`
  - Requires `DIRECT_URL` and prints only its host and database name. Without `--apply` it lists the steps and changes nothing.
  - Stops if the schema already exists, or if `public` is behind the migrations folder.
  - In one transaction: create the schema; create the tables (dropping the generated `CREATE SCHEMA` line); add `coupons_code_live_key`; run `20260925030000_seed_call_outcomes`; add only the three system segments from `20261124000000_lead_segments_import_v2`, which the shared code expects; copy `public._prisma_migrations`.
  - Create role `ai_adoption_app` with a random password. Grant it schema usage plus select, insert, update and delete, sequence usage, and matching default privileges. Then `ALTER ROLE ai_adoption_app SET search_path = ai_adoption`.
  - Create the `ai_adaption` user as `ADMIN` with `hashPassword(process.env.AI_ADOPTION_ADMIN_PASSWORD)`. Stop if the variable is missing or the username exists in main.
  - Write the pooled connection string to `backend/.env.ai-adoption` (add it to `.gitignore`). Never print it.
  - Add `pg` as a direct dependency for this script.

- [ ] **Step 5: Add `npm run db:deploy:ai`.** It runs `prisma migrate deploy` with `PRISMA_TARGET_SCHEMA=ai_adoption`; `prisma.config.ts` then adds `schema=ai_adoption` to the migration URL. Without that variable, nothing changes.

- [ ] **Step 6: Run the tests.** Expected: PASS.

- [ ] **Step 7: Check the whole setup on Docker.** In a fresh database, apply the current tables and migration history to `public`. Run setup without and then with `--apply`, run `db:deploy:ai` (expected: no pending migrations), start the server and confirm `AI Adoption: ready` in the log. As `ai_adoption_app`, `SELECT 1 FROM public.users` must fail with `permission denied`. Repeat the `search_path` and permission checks through PgBouncer in transaction mode, which is how Neon's pooled address works.

- [ ] **Step 8: Commit.** `feat(workspace): setup script and startup check`

---

### Task 3: Login and API access

**Files:**
- Create: `workspace.users.ts`, `workspace.access.ts`, `workspace.access.test.ts`, `workspace.auth.workspace-test.ts`
- Modify: `backend/src/lib/jwt.ts`, `backend/src/middlewares/auth.ts`, `backend/src/modules/auth/auth.service.ts`, `backend/src/modules/admin/admin.service.ts` (lines 32, 41, 192, 288, 312, 374, 512), `backend/src/routes.ts`, `backend/src/modules/customers/customers.service.ts:60`, and the five config loaders in Step 5

**Interfaces (produces):**
```ts
export async function workspaceOfUsername(username: string): Promise<Workspace>; // main first; "main" when unknown
export async function assertUsernameFreeOnOtherSide(username: string): Promise<void>; // 409 "Username already in use"
export function encodeRefreshToken(workspace: Workspace, token: string): string; // main: unchanged; else `ai_adoption.${token}`
export function decodeRefreshToken(raw: string): { workspace: Workspace; token: string };
export function isAllowedForAiAdoption(method: string, path: string): boolean; // path under /api
export function workspaceAccessGuard(req: Request, res: Response, next: NextFunction): void;
export function assertMainWorkspace(service: string): void; // throws `${service} is not available in AI Adoption`
```
`JwtPayload` gains `ws?: "ai_adoption"`. `PublicUser` gains `workspace?: "ai_adoption"`. Both are left out for main, so existing sessions stay valid.

- [ ] **Step 1: Write the failing allow-list test**

```ts
const yes = [["GET","/dashboard"],["POST","/lead/leads/import/file"],["GET","/segments"],["DELETE","/admin/users/1"],["GET","/manager/analytics"],
  ["GET","/audit"],["GET","/tasks/follow-ups"],["GET","/calling/leads/1/calls"],["GET","/calling/call-outcomes"],["GET","/integrations/sources"],
  ["GET","/whatsapp/conversations"],["POST","/whatsapp/lead-bulk/jobs"],["POST","/whatsapp/campaigns"],["POST","/whatsapp/templates/sync"]];
const no = [["GET","/orders"],["GET","/orders/live"],["GET","/customers/live"],["POST","/payments/1/link"],["GET","/shipments"],["GET","/abandonments"],
  ["GET","/offers/active"],["GET","/attendance/me"],["POST","/lead/lpl/sync"],["POST","/calling/leads/1/click-to-call"],["POST","/integrations/sources"],
  ["GET","/whatsapp/cloud-config"],["PATCH","/whatsapp/automations/X"],["POST","/whatsapp/orders/1/confirm"],["GET","/whatsapp/catalog/search"],
  ["GET","/whatsapp/distributors/conversations"],["POST","/whatsapp/send"],["POST","/whatsapp/test/order-confirmation"],
  ["POST","/whatsapp/conversations/1/ai-mode"],["GET","/a-new-module"]];
for (const [m, p] of yes) it(`allows ${m} ${p}`, () => assert.equal(isAllowedForAiAdoption(m, p), true));
for (const [m, p] of no) it(`refuses ${m} ${p}`, () => assert.equal(isAllowedForAiAdoption(m, p), false));
```

- [ ] **Step 2: Write the failing login tests** (real `routes` on an Express app, over HTTP)
  - `AI_ADAPTION` signs in; the user has `workspace: "ai_adoption"`; `GET /dashboard` returns 2 leads when AI has 2 and main has 5.
  - A main user's response has no `workspace` key and `GET /dashboard` returns 5.
  - A token signed without `ws` works as main.
  - Refresh and logout with an AI cookie affect only `ai_adoption.refresh_tokens`.
  - `GET /orders` with the AI token returns 403, and with a main token does not.
  - Creating a user in either side with a username used on the other returns 409.
  - With AI Adoption off, the AI login returns 401 `Invalid username or password`, and an unexpired AI token gets 401.
  - A cached Shopify overlay loaded by main for a phone is not returned by `GET /whatsapp/conversations/:leadId/customer` on the AI side for the same phone: `shopifyCustomer` is `null`.

- [ ] **Step 3: Run both files.** Expected: FAIL.

- [ ] **Step 4: Implement login and access.** `requireAuth` runs its lookups and `next()` inside `runInWorkspace(payload.ws ?? "main", …)`. Mount `workspaceAccessGuard` in `routes.ts` directly after `moduleAccessGuard`; like that guard, it reads the token itself and leaves bad tokens to `requireAuth`.

- [ ] **Step 5: Block outside services on the AI side.** Call `assertMainWorkspace` first in `loadShopifyConfig`, `loadCashfreeConfig`, `loadShiprocketConfig`, `loadFastrrRecoveryConfig` and `loadFastrrConfig`, throwing each file's existing config error type so callers show "not configured". Do the same where the CallerDesk client makes requests. `fetchShopifyCustomerOverlay` returns an empty result on the AI side **before** reading its cache.

- [ ] **Step 6: Run the tests,** plus `npx tsx --test "src/modules/auth/*.test.ts" "src/middlewares/*.test.ts" "src/lib/*.test.ts" "src/modules/role-access.matrix.test.ts"`. Expected: PASS.

- [ ] **Step 7: Commit.** `feat(workspace): AI Adoption login and API access`

---

### Task 4: Shared WhatsApp number

**Files:**
- Create: `workspace.whatsapp-router.ts`, `workspace.whatsapp-router.workspace-test.ts`
- Modify in `backend/src/modules/whatsapp/`: `whatsapp.meta.webhook.routes.ts`, `whatsapp.meta.factory.ts`, `whatsapp.ai.factory.ts`, `whatsapp.factory.ts`, `whatsapp.service.ts`, `whatsapp.lead-bulk.worker.ts`

**Interfaces (produces):**
```ts
export async function workspaceForInbound(m: Pick<NormalizedIncomingMessage, "providerMessageId" | "from" | "replyToProviderMessageId">): Promise<Workspace>;
export async function workspaceForStatus(u: Pick<NormalizedStatusUpdate, "providerMessageId">): Promise<Workspace>;
```

- [ ] **Step 1: Write the failing routing tests.** Each row is one test; all use provider `META`.

| Situation | Side |
|---|---|
| Message id already saved in AI, and main has since messaged the phone | ai_adoption |
| Reply to an AI message, and main messaged the phone later | ai_adoption |
| Plain text; AI messaged last | ai_adoption |
| Plain text; main messaged last | main |
| Plain text; AI's later message has status `FAILED`, main's earlier one was delivered | main |
| No messages; the lead exists only in AI | ai_adoption |
| No messages; the lead exists on both sides | main |
| Unknown phone | main |
| AI's message stored for `919876543210`, `+919876543210` or `9876543210`; reply from `919876543210` (3 tests) | ai_adoption |
| Receipt for an AI message id | ai_adoption |
| Receipt for an unknown id | main |
| AI Adoption off, any message | main |

- [ ] **Step 2: Write the failing behaviour tests**
  - One webhook containing a main reply and an AI reply saves exactly one message on each side; processing it twice adds nothing.
  - With credentials saved only in main, `getMetaWhatsAppProvider()` on the AI side returns a provider with main's phone number id.
  - On the AI side, `markDistributorConversation` leaves `distributorSince` null, so the chat appears in `listConversations`; on main it is set as today.
  - An AI-side "Yes, I'm Interested" tap creates no `WhatsAppFollowupRun`.
  - An AI-side text from a daily-report recipient still calls the report release, with `currentWorkspace() === "main"`.
  - `getWhatsAppProvider()` (AiSensy/Gupshup) returns `null` on the AI side.

- [ ] **Step 3: Run them.** Expected: FAIL.

- [ ] **Step 4: Implement the router** with the five rules in the spec, in that order. Compare the newest `OUTBOUND` row whose status is not `FAILED` on each side by `createdAt`; a tie goes to main. Match phones with `legacyMatchCandidates(normalizeMobile(from))`. If AI Adoption is on and a lookup fails, let the error propagate so the existing webhook retry handles it.

- [ ] **Step 5: Connect it.** In the Meta webhook's `persist`, run each record call inside `runInWorkspace(await workspaceFor…)`. Webhook storage and OMS forwarding do not change. The three functions that read `whatsAppConfig` for sending or AI settings (`getMetaWhatsAppProvider`, `getActiveVerifyToken`, `resolveAIProvider`) read it inside `runInWorkspace("main", …)`.

- [ ] **Step 6: Run the tests,** plus `npx tsx --test "src/modules/whatsapp/*.test.ts"`. Expected: PASS.

- [ ] **Step 7: Commit.** `feat(workspace): share one WhatsApp number between both sides`

---

### Task 5: Background work

**Files:**
- Create: `workspace.jobs.ts`, `workspace.jobs.workspace-test.ts`
- Modify: `whatsapp.lead-bulk.worker.ts` (scheduler), `whatsapp.campaign.scheduler.ts` (scheduler), `lead/import/import.runner.ts` (`resumeInterruptedImports`)

**Interfaces (produces):**
```ts
/** Main first, then ai_adoption if on. One side's error is logged and never stops the other. */
export async function forEachWorkspace<T>(work: (workspace: Workspace) => Promise<T>): Promise<Partial<Record<Workspace, T>>>;
```

- [ ] **Step 1: Write the failing tests**
  - `forEachWorkspace` runs main then AI in sequence, sets `currentWorkspace()` correctly even when called from inside an AI request, and returns main's result when AI throws.
  - An AI import of 3 rows started over HTTP creates 3 leads in AI and 0 in main.
  - An AI import left `PROCESSING` with 2 of 3 rows done finishes with exactly 3 leads after `resumeInterruptedImports()`.
  - With one running bulk job per side and a fake provider, one scheduler tick sends each side's messages once and records them on that side; the two sides' sends never overlap in time.
  - An AI recipient left `CLAIMED` whose message is already saved is marked `SENT` after a restart, and the provider is not called again.
  - A scheduled AI campaign starts and completes on the AI side.

- [ ] **Step 2: Run them.** Expected: FAIL.

- [ ] **Step 3: Implement.** Each scheduler keeps its single timer and `running` flag and calls its tick through `forEachWorkspace`. For bulk sending, `more` is true if either side has more work, and `resumeAt` is the earlier of the two. No other scheduler in `server.ts` changes.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `feat(workspace): run imports and WhatsApp sending for both sides`

---

### Task 6: Screens

**Files:**
- Create: `frontend/lib/workspace.ts`, `frontend/lib/workspace.test.ts`
- Modify in `frontend/`: `lib/api-client/types/auth.types.ts`, `components/app-sidebar.tsx`, `app/dashboard/layout.tsx`, `app/dashboard/page.tsx`, `components/site-header.tsx`, `components/dashboard/admin-dashboard.tsx`, `app/dashboard/leads/page.tsx`, `components/leads/lead-detail-view.tsx`, `components/leads/lead-table.tsx`, `components/whatsapp/inbox/whatsapp-inbox-view.tsx`, `components/whatsapp/inbox/conversation-context-panel.tsx`

**Interfaces (produces):**
```ts
export function isAiAdoptionUser(user: Pick<CurrentUser, "workspace"> | null | undefined): boolean;
export function canOpenInWorkspace(user: CurrentUser | null | undefined, pathname: string): boolean; // always true for main
export function navForWorkspace<S extends { label: string; items: NavLike[] }>(user: CurrentUser, sections: S[]): S[];
```

- [ ] **Step 1: Write the failing tests**
  - For an AI admin, the menu links from `NAV_BY_ROLE.ADMIN` are exactly: `/dashboard`, `/dashboard/reports`, `/dashboard/users`, `/dashboard/groups`, `/dashboard/leads`, `/dashboard/segments`, `/dashboard/whatsapp`, `/dashboard/whatsapp/templates`, `/dashboard/whatsapp/campaigns`, `/dashboard/audit`. No empty headings remain.
  - `canOpenInWorkspace` is true for `/dashboard/leads/123` and `/dashboard/profile`, and false for `/dashboard/orders`, `/dashboard/whatsapp/cloud-config`, `/admin/sales-incentives` and `/dashboard/leads-other`.
  - For a main user, `navForWorkspace` returns the same array and every path is allowed.

- [ ] **Step 2: Run them.** In `frontend/`: `npx tsx --test lib/workspace.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement the menu and page guard** from one list of allowed paths. For AI users the sidebar's second line reads `AI Adoption` instead of `Lead workspace`.

- [ ] **Step 4: Hide what does not apply to AI users, and do not send its requests:**
  - Shell: attendance widgets and `AttendanceProvider`.
  - Dashboard: the Sales Incentives card and `LeadDistributionDashboard`.
  - Leads: `LplSync`, click-to-call, the abandoned-checkout tab and its queries, and previous orders.
  - Inbox: the Lead Distributors tab, Create Order and AI mode.

- [ ] **Step 5: Check switching accounts.** `hooks/useAuth.ts` already clears the query cache on login and logout. Add a test that data cached under a main user is gone after signing in as the AI user.

- [ ] **Step 6: Run and check.** `npx tsx --test lib/workspace.test.ts lib/module-access.test.ts components/whatsapp/inbox/*.test.tsx`, `npx tsc --noEmit`, `npm run lint`. Expected: PASS, and no lint errors that were not there before.

- [ ] **Step 7: Commit.** `feat(workspace): AI Adoption screens`

---

### Task 7: STOP replies (separate; can be dropped)

An addition to the spec that the owner was offered. It affects **both** sides. The main CRM already refuses order messages and payment links to opted-out customers, so someone who replies STOP stops receiving those too.

**Files:**
- Create: `backend/src/modules/whatsapp/whatsapp.opt-out.ts`, `backend/src/modules/whatsapp/whatsapp.opt-out.workspace-test.ts`
- Modify: `whatsapp.meta.webhook.routes.ts`

**Interfaces (produces):**
```ts
export function consentKeyword(text: string | null | undefined): "OPTED_OUT" | "OPTED_IN" | null;
export async function applyConsentKeyword(from: string, text: string | null | undefined, at: Date): Promise<void>; // both sides
```

- [ ] **Step 1: Write the failing tests**
  - `OPTED_OUT` for `STOP`, ` stop `, `Stop.`, `unsubscribe`, `Stop promotions`. `OPTED_IN` for `START`. `null` for `please stop calling me at night`, `non-stop`, an empty string and `null`.
  - STOP from a phone that is a lead on both sides sets `CommunicationPreference` (`WHATSAPP`, `OPTED_OUT`, `source: "WHATSAPP_REPLY"`, `optedOutAt`) on every matching lead on both sides. The next AI bulk preview classes that lead as `OPTED_OUT`.
  - The STOP message still appears in the inbox. Processing it twice makes no further change.

- [ ] **Step 2: Run them.** Expected: FAIL.

- [ ] **Step 3: Implement.** Only an exact word or phrase counts, after trimming, lower-casing and removing trailing punctuation. Call it from `persist.message` after the message is saved, for typed text and button labels.

- [ ] **Step 4: Run the tests.** Expected: PASS.

- [ ] **Step 5: Commit.** `feat(whatsapp): record STOP replies as opt-outs`

---

### Task 8: Full check and handover

**Files:** Create `backend/docs/ai-adoption-runbook.md`; modify the spec.

- [ ] **Step 1: Run every check.** Backend: `npm test`, `npm run test:workspace`, `npm run build`. Frontend: `npx tsc --noEmit`, `npm run build`. Compare any failure with the same command on `main`; only failures that already exist there are acceptable, and they are listed in the handover.

- [ ] **Step 2: Run the existing database tests** for `whatsapp`, `lead`, `admin` and `auth` against an isolated `127.0.0.1:5544/crm_iso`, on `main` and on this branch. Expected: the same results. If that database cannot be set up locally, say so in the handover.

- [ ] **Step 3: Try it in a browser** on local databases with a fake WhatsApp provider. As `AI_ADAPTION`: sign in, import a small file, bulk send, receive a reply, archive it, and open every menu page. Expected: every page loads, the network log has no 403, and no main CRM record appears. Then sign in as a main admin and confirm none of it shows there.

- [ ] **Step 4: Write the runbook:** setup, turning on and off, running migrations on both sides, reading `[ai_adoption]` log lines, and changing the password. Update the spec with the system segments, the STOP decision and the PgBouncer result.

- [ ] **Step 5: Commit.** `docs: AI Adoption runbook`

- [ ] **Step 6: Stop for the owner.** Do not run setup on the live database, set the server variable, push or deploy without explicit approval. The first live send goes only to the team's own numbers.
