-- The Abandoned Leads list asks "which checkouts changed since I last looked?" on every load.
CREATE INDEX "abandonments_updated_at_idx" ON "abandonments"("updated_at");
