-- Customer Message: manual WhatsApp template sends from the Report Automation page.
-- ADDITIVE ONLY: 2 enums and 3 new tables; no existing table, column, index, constraint or row is altered, so it is safe on a database that already holds CRM data and cannot affect the daily report or any WhatsApp table.
-- RECOVERY (documentation only - none of this is executed by Prisma; Prisma migrations are forward-only):
--   * To back out the feature: deploy the previous application build. The tables are used only by the new code and may simply stay (they are empty-safe and unreferenced by older code).
--   * To remove the tables later: ship a NEW migration that drops, in this order (child first), customer_message_status_events, customer_message_recipients, customer_message_batches, then the types
--     customer_message_status and customer_message_batch_status. Take a pg_dump of those three tables first if the sent-message history matters. Do not edit _prisma_migrations by hand.
--   * If this migration ever fails part-way on a database, drop any customer_message_* objects it created, then run: prisma migrate resolve --rolled-back 20261130000000_customer_messages, and deploy again.
CREATE TYPE "customer_message_batch_status" AS ENUM ('SCHEDULED', 'PROCESSING', 'COMPLETED', 'CANCELLED');
CREATE TYPE "customer_message_status" AS ENUM ('SCHEDULED', 'QUEUED', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'UNCERTAIN', 'CANCELLED');

CREATE TABLE "customer_message_batches" (
    "id" UUID NOT NULL,
    "idempotency_key" VARCHAR(80) NOT NULL,
    "template_id" UUID,
    "template_name" VARCHAR(150) NOT NULL,
    "template_language" VARCHAR(10) NOT NULL,
    "template_body" TEXT NOT NULL,
    "values" JSONB NOT NULL,
    "preview_text" TEXT NOT NULL,
    "status" "customer_message_batch_status" NOT NULL DEFAULT 'SCHEDULED',
    "scheduled_for" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "customer_message_batches_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_message_batches_idempotency_key_key" ON "customer_message_batches"("idempotency_key");
CREATE INDEX "customer_message_batches_status_scheduled_for_idx" ON "customer_message_batches"("status", "scheduled_for");
CREATE INDEX "customer_message_batches_created_by_id_created_at_idx" ON "customer_message_batches"("created_by_id", "created_at");

CREATE TABLE "customer_message_recipients" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "lead_id" UUID,
    "name" VARCHAR(150),
    "phone" VARCHAR(20) NOT NULL,
    "status" "customer_message_status" NOT NULL DEFAULT 'SCHEDULED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "provider_message_id" VARCHAR(255),
    "error" VARCHAR(500),
    "queued_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "read_at" TIMESTAMP(3),
    "failed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "customer_message_recipients_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_message_recipients_batch_id_phone_key" ON "customer_message_recipients"("batch_id", "phone");
CREATE INDEX "customer_message_recipients_provider_message_id_idx" ON "customer_message_recipients"("provider_message_id");
CREATE INDEX "customer_message_recipients_status_updated_at_idx" ON "customer_message_recipients"("status", "updated_at");
ALTER TABLE "customer_message_recipients" ADD CONSTRAINT "customer_message_recipients_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "customer_message_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Early Meta status callbacks (a delivered / read / failed that arrives before the send response has been saved), kept until they can be matched.
CREATE TABLE "customer_message_status_events" (
    "id" UUID NOT NULL,
    "provider_message_id" VARCHAR(255) NOT NULL,
    "status" VARCHAR(12) NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "error_code" VARCHAR(100),
    "error_message" VARCHAR(500),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "customer_message_status_events_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_message_status_events_provider_message_id_status_key" ON "customer_message_status_events"("provider_message_id", "status");
CREATE INDEX "customer_message_status_events_created_at_idx" ON "customer_message_status_events"("created_at");
