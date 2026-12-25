CREATE TABLE "location_checks" (
	"id" text PRIMARY KEY,
	"monitor_id" text NOT NULL,
	"location_id" text NOT NULL,
	"round_at" bigint NOT NULL,
	"leased_at" bigint,
	"reported_at" bigint,
	"ok" boolean,
	"status" integer,
	"latency_ms" integer,
	"dns_ms" integer,
	"connect_ms" integer,
	"tls_ms" integer,
	"wait_ms" integer,
	"download_ms" integer,
	"cert_days_left" integer,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "locations" (
	"id" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text,
	"channel_id" text,
	"protocol" integer,
	"last_seen_at" bigint,
	"offline_since" bigint,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "location_ids" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "location_rule" text DEFAULT 'most' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "round_at" bigint;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "round_deadline" bigint;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "votes" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "undecided_at" bigint;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "undecided_ms" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "location_checks_by_monitor" ON "location_checks" ("monitor_id","round_at");--> statement-breakpoint
CREATE INDEX "location_checks_by_age" ON "location_checks" USING brin ("round_at");--> statement-breakpoint
CREATE INDEX "location_checks_waiting" ON "location_checks" ("location_id") WHERE leased_at is null;--> statement-breakpoint
CREATE INDEX "locations_by_org" ON "locations" ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "locations_by_token" ON "locations" ("token_hash");--> statement-breakpoint
ALTER TABLE "locations" ADD CONSTRAINT "locations_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;