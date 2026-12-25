CREATE TABLE "monitor_alerts" (
	"id" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"monitor_id" text NOT NULL,
	"name" text NOT NULL,
	"summary" text NOT NULL,
	"labels" jsonb NOT NULL,
	"matches" boolean NOT NULL,
	"matched_by" text NOT NULL,
	"starts_at" bigint NOT NULL,
	"ends_at" bigint,
	"resolved_at" bigint,
	"seen_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "note" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "matchers" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "alert_expiry_hours" integer DEFAULT 24 NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "alert_last_call_at" bigint;--> statement-breakpoint
CREATE INDEX "monitor_alerts_by_monitor" ON "monitor_alerts" ("monitor_id","ends_at");--> statement-breakpoint
ALTER TABLE "monitor_alerts" ADD CONSTRAINT "monitor_alerts_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;