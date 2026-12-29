# AI Adoption workspace: design

Status: approved by the owner on 2026-12-29 and built. Setup and daily use: `backend/docs/ai-adoption-runbook.md`.

## Intent

AI Adoption is a separate project that will use this CRM to send bulk WhatsApp messages. It needs the same screens and features, but its own leads, chats and users. It shares the existing WhatsApp number.

**Decided by the owner**
- Same app and same screens. AI Adoption's data lives in a separate `ai_adoption` area of the current database.
- One login: `AI_ADAPTION`. After login, the dashboard, leads, imports and WhatsApp all use AI Adoption's tables.
- The same WhatsApp number as the main CRM.
- Code in clear modules, so it is easy to debug later.

**Goals**
- No AI Adoption lead or chat appears in the main CRM, or the other way round.
- A fix to a shared screen or service covers both sides.
- With the feature switched off, the main CRM behaves exactly as it does today.

**Not included**
- Moving a chat from one side to the other.
- A screen that shows both sides together.
- Orders, payments, shipping, calling, attendance or recruitment for AI Adoption.

## Approaches considered

| Approach | Trade-off | Outcome |
|---|---|---|
| Second copy of the app with its own database | Strongest separation; extra hosting and a second web address | Declined by the owner |
| Separate `ai_adoption` schema, same code | Needs one reliable place that picks the table set | **Chosen by the owner** |
| `ai_adoption_*` tables with copied modules | Every fix has to be made twice | Not chosen |

## What was tested first

Run on a throwaway in-memory Postgres using this repo's schema. The live database was not touched.

- All 82 tables can be created in `ai_adoption`, and no foreign key points outside it.
- Creating them from the current Prisma schema matches replaying the 68 migrations, except for one index: `coupons_code_live_key`.
- Prisma queries, raw SQL and transactions stay inside `ai_adoption`.
- The restricted database role was refused when reading `public.users` and deleting from `public.leads`.

The role setup was then tested during the build on Docker Postgres behind PgBouncer in transaction mode, which is how Neon's pooled address works: AI Adoption stayed inside its own tables. **Neon itself has not been tested**; the startup check refuses to switch AI Adoption on if its login reaches the wrong tables.

## Design

### 1. The `workspace` module

New folder `backend/src/modules/workspace/`:

| File | Job |
|---|---|
| `workspace.context.ts` | Remembers which side the current request or job belongs to: `main` or `ai_adoption` |
| `workspace.clients.ts` | One database client per side |
| `workspace.access.ts` | Which APIs AI Adoption may call |
| `workspace.whatsapp-router.ts` | Decides which side an incoming WhatsApp event belongs to |
| `workspace.jobs.ts` | Runs a background job once per side |

`lib/prisma.ts` keeps exporting `prisma`, which now forwards to the current side's client. Existing database calls do not change.

- Log lines written on the AI Adoption side carry `[ai_adoption]`.
- File uploads can lose the request context, so the upload middleware restores it. The lead import has its own test for this.

### 2. Database

- Schema `ai_adoption` holds the same tables as `public`.
- A separate database role can use only `ai_adoption`, with its `search_path` set to it.
- `AI_ADOPTION_DATABASE_URL` holds that connection. **Unset means the feature is fully off.**
- A setup script creates the schema, role, tables and what only the migrations contain (one index, one trigger), adds the default call outcomes and the three built-in segments, and marks existing migrations as applied. It shows what it would do unless run with `--apply`.
- Every later migration must run on both schemas; one command does this.
- At startup, if the AI Adoption connection fails or its migrations are behind, only AI Adoption is switched off, with a clear log line. The main CRM still starts.

### 3. Login

- Same login page. The main users are checked first, then AI Adoption's.
- The access token and refresh cookie record the side. Sessions that exist today remain `main`.
- `AI_ADAPTION` is an `ADMIN`. Usernames are not case-sensitive and are stored in lower case.
- The password is given to the setup script when it runs and stored only as a hash. It is never written to the repo.
- A username cannot be used on both sides.

### 4. What the AI Adoption login sees

**Available:** Dashboard, Users, Groups, Leads (import, export, assign, bulk send), Segments, WhatsApp inbox, archived chats, templates, campaigns, Audit Trail.

**Hidden, and refused by the API:** Orders, Orders Dashboard, Offers, Coupons, Product Weights, Reconciliation, Refunds, Shiprocket, Abandoned Leads, Call Recordings, Reports (it counts orders and calls, so it would only show zeros; owner's decision, 2026-12-29), Performance Matrix, Incentives, Attendance, Sources, Integrations, Virtual Numbers, Tickets, Report Automation, WhatsApp Automations, WhatsApp Config, Google Sheets (LPL) sync, and creating an order from a chat.

- The API uses an allow-list, so a new module stays closed to AI Adoption until someone opens it.
- The Shopify, Cashfree, Shiprocket, Fastrr and CallerDesk clients also refuse to run on the AI Adoption side.
- The sidebar shows "AI Adoption", so it is obvious which side is open.

### 5. WhatsApp on a shared number

**Connection.** Both sides use the credentials saved in the main CRM. AI Adoption cannot view or change them. Each side keeps its own template list, synced from the same Meta account, so both see the same approved templates.

**Incoming messages.** The first rule that matches decides the side:

1. The message is already saved on one side: that side (safe for repeated deliveries).
2. It replies to a specific message or taps a button: the side that sent that message.
3. Otherwise, the side that most recently messaged that phone number.
4. Otherwise, the only side that has the number as a lead.
5. Otherwise, the main CRM, as today.

**Delivery and read receipts** go to the side that sent the message.

**If AI Adoption's database stops answering**, the main CRM's own replies and receipts are not delayed; any other delivery is retried for about 3 minutes and then goes to the main CRM. Main's bulk sends go by main's own opt-outs meanwhile. AI Adoption never sends without main's.

**Unchanged on the main side**
- Raw webhook deliveries are still stored once, in the main tables.
- Daily report replies are still checked in the main CRM.
- Forwarding to the OMS, if switched on, still sends every delivery, including AI Adoption's.

**Bulk sending.** The two sides take turns in one sender, so their combined speed stays within today's limit.

**Sending to every lead.** AI Adoption may send a template to its whole list without a filter (owner's request); the main CRM still requires one.

**One message per phone.** A campaign, like a bulk send, writes to a phone number once, however many leads have it.

**Replies to bulk messages.** In the main CRM, a bulk send moves the chat to "Lead Distributors". On the AI Adoption side it stays in the normal Inbox, the Lead Distributors tab is hidden, and the automatic distributor reply is off. Chats where the customer has replied come first, the newest reply on top (owner's decision, 2026-12-29).

**Digital growth offer.** The two buttons of `digital_growth_offer_1` are answered automatically on both sides ("Register to Confirm": `registration_confirmation`, "Book a Free Demo": `free_demo_confirmation`), by the side that sent the offer (owner's decision, 2026-12-29).

**STOP replies** (added with the owner's approval). A reply of exactly STOP, or a tap on Meta's "Stop promotions" button, opts that phone number out on both sides. Every bulk send and campaign checks this when it is prepared and again before each message. START undoes it. A single template sent by hand and the main CRM's automations do not check it; the owner chose to leave that as it is. The number stays opted out when its lead is deleted (table `whatsapp_opt_outs`, on both sides).

### 6. Background jobs

- **Both sides:** lead imports, bulk sends, campaigns.
- **Main only:** everything else.

## Risks

- **Shared reputation.** Meta rates the number, not the project. Blocks or spam reports from AI Adoption's bulk messages can lower the sending limit for the main CRM too.
- **Shared business name.** AI Adoption's recipients see the existing number and its display name.
- **People on both lists.** After an AI Adoption bulk send, a customer's next typed message goes to AI Adoption (rule 3), even if a telecaller was chatting with them. It returns to the main CRM once the main CRM messages them again.
- **Opt-outs.** Only an exact STOP is understood. Someone who writes "please don't message me again" has to be handled by a person.

## Testing

- Isolation: the same phone number on both sides; every available page and API returns only its own side's data.
- File import, background import, bulk send and campaign all write to the right side.
- Each routing rule, repeated deliveries, and a receipt for each side.
- Every hidden API returns 403.
- Feature off: the existing test suites pass unchanged.

## Rollout

1. Build and test locally on Docker Postgres.
2. With the owner's go-ahead, run the setup script on the live database. It only adds things.
3. Set `AI_ADOPTION_DATABASE_URL` on the server and deploy.
4. Send a small test to the team's own numbers before any real bulk send.

To undo: unset the variable. AI Adoption's data stays in place and the main CRM carries on.

## Left to the builder

Internal names, the size of the AI Adoption connection pool, the exact allow-list entries, and how hidden buttons are removed inside shared screens.
