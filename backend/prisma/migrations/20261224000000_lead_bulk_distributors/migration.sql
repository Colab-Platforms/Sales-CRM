-- AlterTable
ALTER TABLE "whatsapp_campaigns" ADD COLUMN     "backoff_step" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "config" JSONB,
ADD COLUMN     "idempotency_key" VARCHAR(80),
ADD COLUMN     "kind" VARCHAR(20) NOT NULL DEFAULT 'CAMPAIGN',
ADD COLUMN     "paused_until" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "whatsapp_campaign_recipients" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "overrides" JSONB;

-- AlterTable
ALTER TABLE "whatsapp_conversations" ADD COLUMN     "distributor_since" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_campaigns_idempotency_key_key" ON "whatsapp_campaigns"("idempotency_key");

-- CreateIndex
CREATE INDEX "whatsapp_campaigns_kind_status_idx" ON "whatsapp_campaigns"("kind", "status");

-- CreateIndex
CREATE INDEX "whatsapp_conversations_distributor_since_idx" ON "whatsapp_conversations"("distributor_since");

