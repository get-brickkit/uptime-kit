ALTER TABLE "status_pages" ADD COLUMN "domain" text;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "domain_token" text;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "domain_verified_at" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "pages_by_verified_domain" ON "status_pages" USING btree ("domain") WHERE "status_pages"."domain_verified_at" is not null;