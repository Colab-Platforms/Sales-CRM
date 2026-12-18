-- Abandoned Leads rows look up their summary by (reference_type, reference_id) on every page load.
CREATE INDEX "activities_reference_type_reference_id_idx" ON "activities"("reference_type", "reference_id");
