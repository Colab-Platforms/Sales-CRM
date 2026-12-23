-- Leads imported from the Google Sheets (LPL) distributor form joined no campaign segment, so the Leads page's
-- "Distributors" filter listed only the distributors imported from Excel and hid every sheet lead. The sync now tags
-- them on creation (src/modules/lead/lpl/lpl.segment.ts); this backfills the ones already in the database.

-- Only for a database that has no Distributors segment yet: an existing one is the admin's and is left untouched.
INSERT INTO "segments" ("id", "name", "name_key", "color", "updated_at")
SELECT gen_random_uuid(), 'Distributors', 'distributors', '#6366f1', CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "segments" WHERE "name_key" = 'distributors');

INSERT INTO "lead_segments" ("lead_id", "segment_id")
SELECT l."id", s."id"
FROM "leads" l
JOIN "sources" src ON src."id" = l."source_id" AND src."code" = 'GOOGLE_SHEETS_LPL'
CROSS JOIN "segments" s
WHERE s."name_key" = 'distributors'
ON CONFLICT DO NOTHING;
