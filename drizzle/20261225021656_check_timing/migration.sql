ALTER TABLE "checks" ADD COLUMN "dns_ms" integer;--> statement-breakpoint
ALTER TABLE "checks" ADD COLUMN "connect_ms" integer;--> statement-breakpoint
ALTER TABLE "checks" ADD COLUMN "tls_ms" integer;--> statement-breakpoint
ALTER TABLE "checks" ADD COLUMN "wait_ms" integer;--> statement-breakpoint
ALTER TABLE "checks" ADD COLUMN "download_ms" integer;