CREATE TABLE "instance_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"smtp_host" text DEFAULT '' NOT NULL,
	"smtp_port" integer DEFAULT 587 NOT NULL,
	"smtp_secure" boolean DEFAULT false NOT NULL,
	"smtp_user" text DEFAULT '' NOT NULL,
	"smtp_password_enc" text,
	"mail_from" text DEFAULT '' NOT NULL,
	"updated_at" bigint NOT NULL,
	"updated_by" text NOT NULL
);
