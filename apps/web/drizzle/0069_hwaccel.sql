ALTER TABLE "settings" ADD COLUMN "hwaccel" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "hwaccel_error" text;--> statement-breakpoint
UPDATE "settings" SET "hwaccel" = "convert_hwaccel";
