ALTER TABLE "card_meta" ADD COLUMN "fingerprint" text;--> statement-breakpoint
ALTER TABLE "card_meta" ADD COLUMN "finding_source" text;--> statement-breakpoint
CREATE INDEX "card_meta_workspace_fingerprint_idx" ON "card_meta" USING btree ("workspace_id","fingerprint") WHERE "card_meta"."fingerprint" IS NOT NULL;--> statement-breakpoint
-- TB-170 (S23-4): the finding's fingerprint and source go to the history like
-- any card field (as TB-45 did for permanence in 0089).
CREATE OR REPLACE FUNCTION "t_boards_card_meta_fields"(m "card_meta") RETURNS jsonb AS $$
	SELECT jsonb_build_object(
		'kind', m."kind",
		'severity', m."severity",
		'backlogId', m."backlog_id",
		'halfBaked', m."half_baked",
		'report', m."report",
		'notionPageId', m."notion_page_id",
		'notionStatus', m."notion_status",
		'executor', m."executor",
		'branch', m."branch",
		'pullRequests', m."pull_requests",
		'files', m."files",
		'tokens', m."tokens",
		'costUsd', m."cost_usd",
		'contextPack', m."context_pack",
		'permanence', m."permanence",
		'permanenceParams', m."permanence_params",
		'fingerprint', m."fingerprint",
		'findingSource', m."finding_source"
	);
$$ LANGUAGE sql STABLE;--> statement-breakpoint
-- The defaults of a card without a row carry the new keys too: a missing key
-- reads as SQL NULL, not JSON null, and every first write would log them.
CREATE OR REPLACE FUNCTION "t_boards_card_meta_history"() RETURNS trigger AS $$
DECLARE
	changed jsonb := "t_boards_diff"(
		CASE WHEN TG_OP = 'UPDATE' THEN "t_boards_card_meta_fields"(OLD)
		ELSE '{"kind":"task","severity":null,"backlogId":null,"halfBaked":false,"report":null,"notionPageId":null,"notionStatus":null,"executor":null,"branch":null,"pullRequests":[],"files":[],"tokens":null,"costUsd":null,"contextPack":null,"permanence":null,"permanenceParams":null,"fingerprint":null,"findingSource":null}'::jsonb
		END,
		"t_boards_card_meta_fields"(NEW)
	);
BEGIN
	IF changed <> '{}'::jsonb THEN
		INSERT INTO "card_history" ("task_id", "kind", "changes", "actor_id")
		VALUES (NEW."task_id", 'meta', changed, NEW."updated_by");
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
