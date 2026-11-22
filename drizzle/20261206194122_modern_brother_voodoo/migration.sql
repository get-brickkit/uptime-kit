ALTER TABLE "maintenance" ALTER COLUMN "starts_at" SET DEFAULT 0;--> statement-breakpoint
ALTER TABLE "maintenance" ALTER COLUMN "ends_at" SET DEFAULT 0;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "config" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "send_on_recovery" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "kind" text DEFAULT 'once' NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "start_time" text DEFAULT '00:00' NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "duration_min" integer DEFAULT 60 NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "timezone" text DEFAULT 'UTC' NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "weekdays" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "month_days" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "active_from" text;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "active_until" text;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "active" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "activated_at" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "channels" SET "config" = CASE WHEN "kind" = 'email' THEN jsonb_build_object('email', "target") ELSE jsonb_build_object('url', "target") END;--> statement-breakpoint
ALTER TABLE "channels" DROP COLUMN "target";