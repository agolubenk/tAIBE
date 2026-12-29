ALTER TABLE "notebook_chunk" ADD COLUMN "search_masked" "tsvector";--> statement-breakpoint
CREATE INDEX "notebook_chunk_search_masked_idx" ON "notebook_chunk" USING gin ("search_masked") WHERE "notebook_chunk"."search_masked" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "notebook_chunk_workspace_idx" ON "notebook_chunk" USING btree ("workspace_id");
