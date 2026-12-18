-- Adds the "Catalog Sent" lead working status used by the distributor's lead sheets. Additive only: one enum value; no existing row is changed.
ALTER TYPE "lead_working_status" ADD VALUE IF NOT EXISTS 'CATALOG_SENT';
