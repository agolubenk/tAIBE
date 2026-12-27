ALTER TABLE "agent_journal" ADD COLUMN "genome_hash" text;--> statement-breakpoint
ALTER TABLE "agent_journal" ADD COLUMN "prompt_hash" text;--> statement-breakpoint
ALTER TABLE "agent_journal" ADD COLUMN "wake" text;--> statement-breakpoint
ALTER TABLE "agent_journal" ADD COLUMN "parent_id" text;--> statement-breakpoint
CREATE INDEX "agent_journal_parent_idx" ON "agent_journal" USING btree ("parent_id") WHERE "agent_journal"."parent_id" is not null;