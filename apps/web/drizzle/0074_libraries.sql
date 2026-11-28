CREATE TABLE "libraries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"dir" text NOT NULL,
	"owner_id" text NOT NULL,
	"root_node_id" uuid,
	"album_per_folder" boolean DEFAULT false NOT NULL,
	"scan_gen" integer DEFAULT 0 NOT NULL,
	"last_scan_at" timestamp with time zone,
	"progress" jsonb,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "albums" ADD COLUMN "source_folder_id" uuid;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "src_mtime" bigint;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "library_id" uuid;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "lib_seen" integer;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "offline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "libraries" ADD CONSTRAINT "libraries_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "albums" ADD CONSTRAINT "albums_source_folder_id_nodes_id_fk" FOREIGN KEY ("source_folder_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_library_id_libraries_id_fk" FOREIGN KEY ("library_id") REFERENCES "public"."libraries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "albums_source_folder_idx" ON "albums" USING btree ("source_folder_id") WHERE "albums"."source_folder_id" is not null;--> statement-breakpoint
CREATE INDEX "nodes_library_id_idx" ON "nodes" USING btree ("library_id") WHERE "nodes"."library_id" is not null;--> statement-breakpoint
CREATE INDEX "nodes_offline_at_idx" ON "nodes" USING btree ("offline_at") WHERE "nodes"."offline_at" is not null;--> statement-breakpoint
-- P4 external libraries: the database refuses to change a library's files unless the scanner says it is syncing.
-- Append to the migration drizzle-kit generates for P4 (hand-written, so it is not in the schema).
-- The scanner (lib/libraries.ts) and Admin's add/remove/delete do `set local nimbus.library_sync = 'on'` inside
-- their transaction. Everything else (ratings, tags, thumbnails, hashes, scan state, albums, shares) is untouched.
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
    ) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
END
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER nimbus_library_nodes_guard BEFORE INSERT OR UPDATE OR DELETE ON nodes
  FOR EACH ROW EXECUTE FUNCTION nimbus_library_nodes_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION nimbus_library_versions_guard() RETURNS trigger AS $$
BEGIN
  IF current_setting('nimbus.library_sync', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM nodes n WHERE n.id = OLD.node_id AND n.library_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  ELSIF TG_OP = 'INSERT' THEN
    IF EXISTS (SELECT 1 FROM nodes n WHERE n.id = NEW.node_id AND n.library_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  ELSE
    IF NEW.s3_key IS DISTINCT FROM OLD.s3_key AND EXISTS (SELECT 1 FROM nodes n WHERE n.id = OLD.node_id AND n.library_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
END
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER nimbus_library_versions_guard BEFORE INSERT OR UPDATE OR DELETE ON file_versions
  FOR EACH ROW EXECUTE FUNCTION nimbus_library_versions_guard();
