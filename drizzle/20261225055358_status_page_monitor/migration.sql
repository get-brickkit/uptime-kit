ALTER TABLE "monitors" ADD COLUMN "components" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "degraded_is_down" boolean DEFAULT false NOT NULL;