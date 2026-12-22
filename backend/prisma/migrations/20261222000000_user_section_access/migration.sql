-- Granular Team Lead access: extra Admin Panel sections granted to one telecaller. Additive only: one new table, no change to any existing table or row.
-- NOT applied to production by this change - review, then run `prisma migrate deploy` as part of an approved release.
CREATE TABLE "user_section_access" (
    "user_id" UUID NOT NULL,
    "section" VARCHAR(50) NOT NULL,
    "granted_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_section_access_pkey" PRIMARY KEY ("user_id","section")
);

ALTER TABLE "user_section_access" ADD CONSTRAINT "user_section_access_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_section_access" ADD CONSTRAINT "user_section_access_granted_by_id_fkey" FOREIGN KEY ("granted_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
