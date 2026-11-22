ALTER TABLE "monitors" ADD COLUMN "accepted_status" text DEFAULT '200-399' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "method" text DEFAULT 'GET' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "headers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "body" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "ignore_tls" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "follow_redirects" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "invert" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "max_response_ms" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "json_path" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "json_op" text DEFAULT '==' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "json_expected" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "dns_type" text DEFAULT 'A' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "dns_server" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "push_token" text;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "retry_interval_sec" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "resend_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "last_alert_at" bigint;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "description" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "tags" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "group_name" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "monitors_by_push_token" ON "monitors" USING btree ("push_token");--> statement-breakpoint
UPDATE "monitors" SET "accepted_status" = "status_min" || '-' || "status_max";--> statement-breakpoint
ALTER TABLE "monitors" DROP COLUMN "status_min";--> statement-breakpoint
ALTER TABLE "monitors" DROP COLUMN "status_max";