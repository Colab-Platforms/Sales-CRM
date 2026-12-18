-- Customer Message: a Manager's private saved recipients (any valid WhatsApp number, kept for that Manager only; not CRM leads).
-- ADDITIVE ONLY: one new table; no existing table, column, index, constraint or row is altered, so it is safe on a database that already holds CRM data.
-- ROLLBACK (only if ever needed; it deletes the private saved recipients and nothing else):
--   DROP TABLE "customer_message_contacts"; DELETE FROM "_prisma_migrations" WHERE migration_name = '20261202120000_customer_message_contacts';
CREATE TABLE "customer_message_contacts" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "phone" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_message_contacts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "customer_message_contacts_owner_id_phone_key" ON "customer_message_contacts"("owner_id", "phone");
