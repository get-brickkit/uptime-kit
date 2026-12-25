-- One row for each identity at a provider. Two sign-ins at the same moment could write it twice, and then neither
-- worked again. The oldest row stays: the others are copies of it.
DELETE FROM "account" AS a USING "account" AS b
WHERE a."provider_id" = b."provider_id"
	AND a."account_id" = b."account_id"
	AND (a."created_at", a."id") > (b."created_at", b."id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "account_provider_account_idx" ON "account" ("provider_id","account_id");
