# Runbook: the AI Adoption side

AI Adoption is the same CRM on its own tables (`ai_adoption` in the same database), for its own login, `AI_ADAPTION`. It sends from the main CRM's WhatsApp number. Design: `docs/superpowers/specs/2026-12-28-ai-adoption-workspace-design.md`.

The switch is one server variable, `AI_ADOPTION_DATABASE_URL`. Not set = off, and the main CRM behaves as it always did.

## First-time setup (once per database)

Run from `backend/`, on a computer whose `.env` points at the database you mean. The steps only add things; no existing main CRM table is changed.

1. Take a database backup or snapshot.
2. Check that `.env` has `DATABASE_URL` (what the app uses) and `DIRECT_URL` (the same database without `-pooler` in the host name).
3. `npm run db:deploy`, so that the main CRM is up to date. Setup refuses to run if it is not. **This step is needed before deploying this code even if AI Adoption stays off:** it adds the table `whatsapp_opt_outs`, and without it the main CRM cannot send in bulk, run campaigns or delete leads.
4. Give the new user's password for this window only (PowerShell). Do not write it in a file:
   `$env:AI_ADOPTION_ADMIN_PASSWORD = "<the password>"`
5. `npm run ai-adoption:setup` changes nothing. It prints the database and the steps. **Check the `Database:` line.**
6. `npm run ai-adoption:setup -- --apply` does it, all or nothing.
7. Copy the value in `backend/.env.ai-adoption` to the server as `AI_ADOPTION_DATABASE_URL`, then **delete the file**. It contains a database password.
8. Deploy the backend and the frontend. The backend log must say `AI Adoption: ready`.
9. Sign in as `AI_ADAPTION`, open WhatsApp > Templates and press **Sync Meta templates**.
10. Send the first bulk message **only to the team's own numbers**. Reply to one, check that the reply is in AI Adoption's Inbox, reply `STOP` to another, and check that it is skipped next time.

If setup loses its connection at the very end, it may have finished although it reports an error and has deleted `.env.ai-adoption`. If `ai_adoption` exists in the database, do not run setup again: give the database user a new password with `ALTER ROLE ai_adoption_app PASSWORD '...'` and put it in the connection string yourself.

**Never run `npm run db:deploy:ai` before the setup.** It would create an incomplete `ai_adoption` area, and setup then refuses to run.

## Every later migration

Both sides need every migration. Run both, then deploy:

```
npm run db:deploy
npm run db:deploy:ai
```

If the second one is forgotten, only AI Adoption goes off; the log names the missing migrations. Run it, and the side comes back within a minute. In migrations, write table names without `public.`, or the AI Adoption run would change the main tables.

## Turning it off and on

- **Off:** remove `AI_ADOPTION_DATABASE_URL` and restart. Its login stops working and its data stays. Bulk sends, campaigns and imports in progress wait.
- **While it is off, every WhatsApp reply goes to the main CRM**, including replies to messages AI Adoption sent.
- **On:** set the variable again and restart. Waiting sends then continue, so cancel any you no longer want first.

## If AI Adoption's database stops answering

The main CRM carries on. It sends by its own STOP records (every STOP is written to both sides), and its own replies and receipts are not delayed. Any other WhatsApp message waits about 3 minutes in case it belongs to AI Adoption, then goes to the main CRM's Inbox. AI Adoption itself sends nothing until it can check the main CRM's opt-outs.

## Reading the log

| Line | Meaning |
|---|---|
| `AI Adoption: ready` | On |
| `AI Adoption: OFF - <reason>` | Off because of `<reason>`; tried again every minute. The main CRM is not affected |
| `[INFO] [ai_adoption] ...`, `[ERROR] [ai_adoption] ...` | Written while working for AI Adoption. Search for `[ai_adoption]` to see only its lines |

Lines without the mark belong to the main CRM.

## Where to look when something is wrong

All in `backend/src/modules/workspace/` unless stated.

| Problem | File |
|---|---|
| A page or button answers "not available" (403) | `workspace.access.ts`: the list of allowed requests |
| A page is missing from the menu, or sends you back to the dashboard | `frontend/lib/workspace.ts`: the list of pages |
| A WhatsApp reply arrived on the wrong side | `workspace.whatsapp-router.ts`: the rules are at the top |
| An import, bulk send or campaign does not continue | `workspace.jobs.ts` |
| The side does not switch on | `workspace.startup.ts`, and the log line above |
| STOP or START | `../whatsapp/whatsapp.opt-out.ts` |

A new module is closed to AI Adoption until it is added to both lists.

## Password

Sign in as `AI_ADAPTION`, open Users, and press **Change Password** next to the user in All Admins. If the password is lost, another AI Adoption admin can change it the same way; without one, a developer has to store a new hash in `ai_adoption.users`.

## Good to know

- **One number, one reputation.** Blocks and spam reports caused by AI Adoption's messages can lower the main CRM's sending limit too.
- **Someone on both lists:** their next message goes to the side that wrote to them last.
- **STOP** (also `unsubscribe`, `opt out`, or Meta's "Stop promotions" button) stops bulk sends and campaigns to that phone number from both sides. In the main CRM it also blocks order messages and payment links. `START` undoes it. It does not stop a single template sent by hand, or the main CRM's automatic WhatsApp messages.
- **A STOP outlives the lead.** Delete the lead and import the number again: it is still skipped. Leads deleted before this release are not covered.
- **A campaign writes to a phone number once**, however many leads have it; the preview says how many were left out.
- **Sending to every lead:** AI Adoption can select all its leads and send without a filter, up to 5,000 in one send. The main CRM still asks for a filter first.
- **Digital growth offer:** a tap on "Register to Confirm" or "Book a Free Demo" is answered automatically if AI Adoption's own template list has `registration_confirmation` and `free_demo_confirmation` as approved (press **Sync Meta templates**). If an answer was not sent, the lead's timeline says why.
- **Reports** is hidden: it counts orders and calls, which AI Adoption does not have.

## Trying it on your own computer

From `backend/`, with Docker running: `npx tsx sandbox/ai-adoption-local.mts`. It starts both sides on a throwaway database with a pretend WhatsApp, and prints the address and the logins. It never uses `.env` and sends no real message. Add `--reset` to start again from empty.

## Tests

`npm run test:workspace` needs a local Postgres in Docker; the address is at the top of `workspace.testkit.ts`. It never uses `.env`.
