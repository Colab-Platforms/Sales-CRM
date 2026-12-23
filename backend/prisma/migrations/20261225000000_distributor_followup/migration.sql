-- AlterEnum
ALTER TYPE "activity_type" ADD VALUE 'WHATSAPP_DISTRIBUTOR_INTERESTED';
ALTER TYPE "activity_type" ADD VALUE 'WHATSAPP_FOLLOWUP_BLOCKED';

-- AlterTable
ALTER TABLE "whatsapp_messages" ADD COLUMN     "interactive" JSONB;

-- CreateTable
CREATE TABLE "whatsapp_followup_runs" (
    "id" UUID NOT NULL,
    "flow" VARCHAR(40) NOT NULL,
    "lead_id" UUID NOT NULL,
    "trigger_message_id" UUID NOT NULL,
    "template_name" VARCHAR(150) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "outbound_message_id" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claimed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_followup_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_followup_runs_trigger_message_id_key" ON "whatsapp_followup_runs"("trigger_message_id");

-- CreateIndex
CREATE INDEX "whatsapp_followup_runs_status_created_at_idx" ON "whatsapp_followup_runs"("status", "created_at");

-- CreateIndex
CREATE INDEX "whatsapp_followup_runs_lead_id_created_at_idx" ON "whatsapp_followup_runs"("lead_id", "created_at");
