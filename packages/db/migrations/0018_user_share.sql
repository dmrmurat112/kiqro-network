ALTER TABLE "campaigns" ADD COLUMN "user_share_bps" integer;--> statement-breakpoint
ALTER TABLE "clicks" ADD COLUMN "user_share_bps" integer;--> statement-breakpoint
ALTER TABLE "placements" ADD COLUMN "full_points_per_usd" numeric(18, 6);