CREATE TABLE "geo_places" (
	"id" integer PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"admin1" text,
	"country" text NOT NULL,
	"cc" text NOT NULL,
	"lat" real NOT NULL,
	"lng" real NOT NULL,
	"population" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "tz_offset" integer;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "rating" smallint;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "date_source" text;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "gps_source" text;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "rating_source" text;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "xmp_checked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "place_id" integer;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "geonames_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "geo_places_lat_lng_idx" ON "geo_places" USING btree ("lat","lng");--> statement-breakpoint
UPDATE file_versions SET date_source='exif' WHERE gps_checked AND taken_at IS NOT NULL AND date_source IS NULL;
--> statement-breakpoint
UPDATE file_versions SET gps_source='exif' WHERE lat IS NOT NULL AND gps_source IS NULL;
