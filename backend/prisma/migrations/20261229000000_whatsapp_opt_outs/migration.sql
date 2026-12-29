-- WhatsApp opt-outs that outlive their lead. An opt-out is stored on the lead (communication_preferences) and is deleted with it, so importing the same number again would message someone who said STOP.
-- Deleting a lead now leaves its opted-out number here (src/modules/whatsapp/whatsapp.opt-out.ts). Additive: no existing table is touched.
CREATE TABLE "whatsapp_opt_outs" (
    "phone" VARCHAR(20) NOT NULL,
    "opted_out_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_opt_outs_pkey" PRIMARY KEY ("phone")
);
