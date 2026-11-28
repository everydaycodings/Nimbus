CREATE TABLE "stacks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"cover_node_id" uuid,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "content_id" text;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "burst_id" text;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "duration_ms" integer;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "motion_key" text;--> statement-breakpoint
ALTER TABLE "file_versions" ADD COLUMN "stack_checked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "live_of_id" uuid;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "stack_id" uuid;--> statement-breakpoint
ALTER TABLE "nodes" ADD COLUMN "stack_opt_out" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stacks" ADD CONSTRAINT "stacks_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stacks" ADD CONSTRAINT "stacks_cover_node_id_nodes_id_fk" FOREIGN KEY ("cover_node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_live_of_id_nodes_id_fk" FOREIGN KEY ("live_of_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_stack_id_stacks_id_fk" FOREIGN KEY ("stack_id") REFERENCES "public"."stacks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "file_versions_taken_idx" ON "file_versions" USING btree ("taken_at");--> statement-breakpoint
CREATE INDEX "file_versions_burst_idx" ON "file_versions" USING btree ("burst_id") WHERE "file_versions"."burst_id" is not null;--> statement-breakpoint
CREATE INDEX "nodes_live_of_idx" ON "nodes" USING btree ("live_of_id") WHERE "nodes"."live_of_id" is not null;--> statement-breakpoint
CREATE INDEX "nodes_stack_idx" ON "nodes" USING btree ("stack_id") WHERE "nodes"."stack_id" is not null;