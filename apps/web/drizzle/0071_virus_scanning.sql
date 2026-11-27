ALTER TABLE "file_versions" ADD COLUMN "scan_state" text;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "scan_virus" text;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "scanned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "av_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "av_max_bytes" bigint DEFAULT 1073741824 NOT NULL;--> statement-breakpoint
ALTER TABLE "transfer_files" ADD COLUMN "scan_state" text;--> statement-breakpoint
ALTER TABLE "transfer_files" ADD COLUMN "scan_virus" text;--> statement-breakpoint
ALTER TABLE "transfer_files" ADD COLUMN "scanned_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "file_versions_infected_idx" ON "file_versions" USING btree ("scanned_at") WHERE "file_versions"."scan_state" = 'infected';