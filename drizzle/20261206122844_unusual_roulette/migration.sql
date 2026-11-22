CREATE TABLE "invitation" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"inviter_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organization" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"logo" text,
	"created_at" timestamp NOT NULL,
	"metadata" text,
	CONSTRAINT "organization_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "channels" DROP CONSTRAINT "channels_owner_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "incidents" DROP CONSTRAINT "incidents_owner_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "maintenance" DROP CONSTRAINT "maintenance_owner_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "monitors" DROP CONSTRAINT "monitors_owner_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "status_pages" DROP CONSTRAINT "status_pages_owner_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "status_posts" DROP CONSTRAINT "status_posts_owner_id_user_id_fk";
--> statement-breakpoint
DROP INDEX "monitors_by_owner";--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "maintenance" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "monitors" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "active_organization_id" text;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "status_posts" ADD COLUMN "org_id" text;--> statement-breakpoint
-- Existing data: each account gets an organization (its own id, so the mapping is the identity) with the account as owner, and its rows move to it.
INSERT INTO "organization" ("id", "name", "slug", "created_at")
SELECT "id", coalesce(nullif("name", ''), split_part("email", '@', 1)) || '''s team',
	coalesce(nullif(trim(both '-' from lower(regexp_replace(coalesce(nullif("name", ''), split_part("email", '@', 1)), '[^a-zA-Z0-9]+', '-', 'g'))), ''), 'team') || '-' || substr(md5("id"), 1, 8),
	now()
FROM "user";--> statement-breakpoint
INSERT INTO "member" ("id", "organization_id", "user_id", "role", "created_at")
SELECT gen_random_uuid()::text, "id", "id", 'owner', now() FROM "user";--> statement-breakpoint
UPDATE "session" SET "active_organization_id" = "user_id";--> statement-breakpoint
UPDATE "channels" SET "org_id" = "owner_id";--> statement-breakpoint
UPDATE "incidents" SET "org_id" = "owner_id";--> statement-breakpoint
UPDATE "maintenance" SET "org_id" = "owner_id";--> statement-breakpoint
UPDATE "monitors" SET "org_id" = "owner_id";--> statement-breakpoint
UPDATE "status_pages" SET "org_id" = "owner_id";--> statement-breakpoint
UPDATE "status_posts" SET "org_id" = "owner_id";--> statement-breakpoint
ALTER TABLE "channels" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "maintenance" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "monitors" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "status_posts" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_inviter_id_user_id_fk" FOREIGN KEY ("inviter_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invitation_organizationId_idx" ON "invitation" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "invitation_email_idx" ON "invitation" USING btree ("email");--> statement-breakpoint
CREATE INDEX "member_organizationId_idx" ON "member" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "member_userId_idx" ON "member" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "organization_slug_idx" ON "organization" USING btree ("slug");--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance" ADD CONSTRAINT "maintenance_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitors" ADD CONSTRAINT "monitors_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_pages" ADD CONSTRAINT "status_pages_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_posts" ADD CONSTRAINT "status_posts_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitors_by_org" ON "monitors" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "channels" DROP COLUMN "owner_id";--> statement-breakpoint
ALTER TABLE "incidents" DROP COLUMN "owner_id";--> statement-breakpoint
ALTER TABLE "maintenance" DROP COLUMN "owner_id";--> statement-breakpoint
ALTER TABLE "monitors" DROP COLUMN "owner_id";--> statement-breakpoint
ALTER TABLE "status_pages" DROP COLUMN "owner_id";--> statement-breakpoint
ALTER TABLE "status_posts" DROP COLUMN "owner_id";