-- Photos review fixes (P2 metadata, P3 live/stacks). Hand-written; the column and indexes are also in lib/db/schema.ts.
-- M8: who set the description ("user" once edited, so a clear stays cleared).
ALTER TABLE "file_versions" ADD COLUMN "description_source" text;--> statement-breakpoint
-- M3: the .xmp and place-name sweeps read only what is left to do.
CREATE INDEX "file_versions_xmp_todo_idx" ON "file_versions" USING btree ("created_at" DESC NULLS LAST) WHERE "file_versions"."xmp_checked" = false;--> statement-breakpoint
CREATE INDEX "file_versions_geocode_todo_idx" ON "file_versions" USING btree ("created_at" DESC NULLS LAST) WHERE "file_versions"."place_id" is null and "file_versions"."lat" is not null;--> statement-breakpoint
-- M3: versions that never need an .xmp read: not a current version of an untrashed, non-vault, unencrypted photo or
-- video. The regexes are MEDIA_NAME_RE, MEDIA_MIME_RE and NOT_MEDIA_NAME_RE from @nimbus/shared/file-rules.
UPDATE "file_versions" v SET "xmp_checked" = true
WHERE v."xmp_checked" = false AND NOT EXISTS (
  SELECT 1 FROM "nodes" n
  WHERE n."current_version_id" = v."id" AND v."enc_key" IS NULL AND n."vault_id" IS NULL AND n."trashed_at" IS NULL
    AND (n."name" ~* '(\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg|tiff?|ico)$)|(\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpe?g|3gp|ogv)$)|(\.(dng|cr2|cr3|nef|nrw|arw|srf|sr2|raf|orf|rw2|pef|srw|x3f|3fr|iiq|erf|kdc|mrw)$)'
      OR (v."mime" ~ '^(image|video)/' AND n."name" !~* '\.(ts|mts|m2ts)$'))
);
