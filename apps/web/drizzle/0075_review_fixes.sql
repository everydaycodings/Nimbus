ALTER TABLE "file_versions" ADD COLUMN "description_source" text;--> statement-breakpoint
CREATE INDEX "file_versions_xmp_todo_idx" ON "file_versions" USING btree ("created_at" DESC NULLS LAST) WHERE "file_versions"."xmp_checked" = false;--> statement-breakpoint
CREATE INDEX "file_versions_geocode_todo_idx" ON "file_versions" USING btree ("created_at" DESC NULLS LAST) WHERE "file_versions"."place_id" is null and "file_versions"."lat" is not null;--> statement-breakpoint
CREATE INDEX "nodes_library_s3_key_idx" ON "nodes" USING btree ("library_id","s3_key") WHERE "nodes"."library_id" is not null;--> statement-breakpoint
-- M3: versions that never need an .xmp read: not a current version of an untrashed, non-vault, unencrypted photo or
-- video. The regexes are MEDIA_NAME_RE, MEDIA_MIME_RE and NOT_MEDIA_NAME_RE from @nimbus/shared/file-rules.
UPDATE "file_versions" v SET "xmp_checked" = true
WHERE v."xmp_checked" = false AND NOT EXISTS (
  SELECT 1 FROM "nodes" n
  WHERE n."current_version_id" = v."id" AND v."enc_key" IS NULL AND n."vault_id" IS NULL AND n."trashed_at" IS NULL
    AND (n."name" ~* '(\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg|tiff?|ico)$)|(\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpe?g|3gp|ogv)$)|(\.(dng|cr2|cr3|nef|nrw|arw|srf|sr2|raf|orf|rw2|pef|srw|x3f|3fr|iiq|erf|kdc|mrw)$)'
      OR (v."mime" ~ '^(image|video)/' AND n."name" !~* '\.(ts|mts|m2ts)$'))
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION nimbus_library_nodes_guard() RETURNS trigger AS $$
BEGIN
  IF current_setting('nimbus.library_sync', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.library_id IS NOT NULL THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.library_id IS NOT NULL OR EXISTS (SELECT 1 FROM nodes p WHERE p.id = NEW.parent_id AND p.library_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  ELSE
    IF OLD.library_id IS NOT NULL AND (
      NEW.name IS DISTINCT FROM OLD.name
      OR NEW.parent_id IS DISTINCT FROM OLD.parent_id
      OR NEW.s3_key IS DISTINCT FROM OLD.s3_key
      OR NEW.trashed_at IS DISTINCT FROM OLD.trashed_at
      OR NEW.library_id IS DISTINCT FROM OLD.library_id
      OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
    ) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.library_id IS NULL AND (
      NEW.library_id IS NOT NULL
      OR (NEW.parent_id IS DISTINCT FROM OLD.parent_id
        AND EXISTS (SELECT 1 FROM nodes p WHERE p.id = NEW.parent_id AND p.library_id IS NOT NULL))
    ) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
END
$$ LANGUAGE plpgsql;
