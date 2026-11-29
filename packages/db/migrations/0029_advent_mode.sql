ALTER TABLE "users" ADD COLUMN "advent_score" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "advent_global_rank" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "advent_division_rank" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "advent_last_solve_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "advent_last_tiebreak_solve_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "challenges_advent_day_unique" ON "challenges" USING btree ((("data" ->> 'adventDay'))) WHERE ("challenges"."data" ->> 'mode') = 'advent';--> statement-breakpoint
CREATE INDEX "users_advent_global_leaderboard_idx" ON "users" USING btree (advent_global_rank ASC) WHERE advent_global_rank IS NOT NULL;--> statement-breakpoint
CREATE INDEX "users_advent_division_leaderboard_idx" ON "users" USING btree (division, advent_global_rank ASC) WHERE advent_global_rank IS NOT NULL;