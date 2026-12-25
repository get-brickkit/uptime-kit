CREATE TABLE "status_subscribers" (
	"id" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"page_id" text NOT NULL,
	"email" text NOT NULL,
	"created_at" bigint NOT NULL,
	"confirmed_at" bigint,
	"mailed_at" bigint NOT NULL,
	"mails" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "email_updates" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "subscribers_by_page_email" ON "status_subscribers" ("page_id","email");--> statement-breakpoint
ALTER TABLE "status_subscribers" ADD CONSTRAINT "status_subscribers_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;