# Runbook: Customer Message migrations - rules and recovery

| Order | Migration | What it adds |
|---|---|---|
| 1 | `20261130000000_customer_messages` | 2 enum types and 3 new tables (`customer_message_batches`, `customer_message_recipients`, `customer_message_status_events`) with their indexes and one foreign key |
| 2 | `20261201000000_customer_message_review_snapshot` | 2 nullable columns on `customer_message_batches`: `template_snapshot`, `request_hash` |

Both are additive: no table or column that existed before them is changed. The release needs both. Prisma migrations are forward-only; nothing in this document is run automatically.

## Do not follow the comment at the top of migration 1
`20261130000000_customer_messages/migration.sql` starts with an old `ROLLBACK` comment. **Do not follow it.** It suggests deleting the migration's row from the `_prisma_migrations` table. **Never delete or edit rows in `_prisma_migrations` by hand.** Use the recovery steps below instead.

The comment is still in the file on purpose. This is the exact text that was applied to the database, and Prisma stores a checksum of the whole file, comments included. The comment was rewritten after the migration had been applied, which made the file's checksum differ from the recorded one; the applied text was then restored. Its recorded SHA-256 is:

`3475eb2f0981fb40277d8885384bff89b5bd1f815404cc3b31e310aff80f6c09`

## Rules for migration files
- Never edit a `migration.sql` that has been applied to any database, not even a comment or whitespace. Put changes in a new migration and notes in a document like this one.
- Keep LF line endings. The root `.gitattributes` does this for new checkouts. A copy checked out before that rule existed may still have CRLF: check with `git ls-files --eol "backend/prisma/migrations/*/migration.sql"` (the `w/` column must say `w/lf`) before applying anything from it.
- Never run `prisma migrate dev` or `prisma migrate reset` against a shared or production database. They are development commands and can reset the database.
- Every command that writes to production needs explicit approval.

## Before applying a migration to production
1. Use a checkout of the release commit, and a direct (non-pooled) connection: set `DIRECT_URL` to the direct form of the same database as `DATABASE_URL`.
2. Run `npx prisma migrate status`. Continue only if the pending list is exactly what you intend to apply, with no failed or mismatched history. `npx prisma migrate deploy` applies **every** pending migration.
3. Take the platform's usual database snapshot or backup.
4. Apply with `npx prisma migrate deploy`, before the new application build goes live.
5. Run `npx prisma migrate status` again, and check that `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema --script` reports no unexpected change.

## Recovery
- **To back out the feature:** deploy the previous application build. The Customer Message tables and columns are used only by the new code and may simply stay; older code does not reference them.
- **To remove the tables later:** write and ship a **new** migration that drops, in this order (child first), `customer_message_status_events`, `customer_message_recipients` and `customer_message_batches`, then the types `customer_message_status` and `customer_message_batch_status`. Dropping `customer_message_batches` also removes the two columns of migration 2. Take a `pg_dump` of the three tables first if the sent-message history matters. This permanently deletes that history.
- **If migration 1 fails part-way on a database** (Prisma shows it as failed): stop and inspect what was really created. Take a backup, drop only the `customer_message_*` objects that this failed run created, then run `npx prisma migrate resolve --rolled-back 20261130000000_customer_messages` and deploy again. This applies only to a failed run. Never use it, or drop these objects, on a database where the migration finished successfully.
- **If migration 2 fails:** stop and inspect whether either column was added before doing anything else. Use `prisma migrate resolve` only after the real state of the database is known.
