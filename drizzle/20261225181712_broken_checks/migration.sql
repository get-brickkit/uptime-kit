ALTER TABLE "monitors" ADD COLUMN "broken" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "unanswered" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "broken_told" jsonb DEFAULT '{}' NOT NULL;