-- Customer Message: keep what the user reviewed, and a fingerprint of the send request.
-- ADDITIVE ONLY: two nullable columns on the table created by 20261130000000_customer_messages; no existing column or row is changed.
--   template_snapshot: the full reviewed template (name, language, category, body, variables, header / footer / buttons). It is compared again at the moment of sending; a row without one is never sent.
--   request_hash:      sha-256 of what was submitted, so a reused request key can never report a CHANGED message as already sent.
ALTER TABLE "customer_message_batches" ADD COLUMN "template_snapshot" JSONB;
ALTER TABLE "customer_message_batches" ADD COLUMN "request_hash" CHAR(64);
