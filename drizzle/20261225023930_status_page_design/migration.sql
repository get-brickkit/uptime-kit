ALTER TABLE "status_pages" ADD COLUMN "design" text DEFAULT 'signal' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "brand_color" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "brand_up" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "corners" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "width" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "history" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "header_url" text DEFAULT '' NOT NULL;