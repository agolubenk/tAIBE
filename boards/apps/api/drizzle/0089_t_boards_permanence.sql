CREATE TABLE "guard_run" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"task_id" text NOT NULL,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"run_url" text NOT NULL,
	"summary" text,
	"ran_at" timestamp NOT NULL,
	"run_created_at" timestamp NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"run_id" bigint DEFAULT 0 NOT NULL,
	"bug_task_id" text,
	CONSTRAINT "guard_run_status_check" CHECK ("guard_run"."status" IN ('green', 'red')),
	CONSTRAINT "guard_run_source_check" CHECK ("guard_run"."source" IN ('ci', 'script', 'nerve', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "card_meta" ADD COLUMN "permanence" text;--> statement-breakpoint
ALTER TABLE "card_meta" ADD COLUMN "permanence_params" jsonb;--> statement-breakpoint
ALTER TABLE "card_meta" ADD COLUMN "next_due_at" timestamp;--> statement-breakpoint
ALTER TABLE "guard_run" ADD CONSTRAINT "guard_run_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "guard_run" ADD CONSTRAINT "guard_run_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "guard_run" ADD CONSTRAINT "guard_run_bug_task_id_task_id_fk" FOREIGN KEY ("bug_task_id") REFERENCES "public"."task"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "guard_run_task_run_url_idx" ON "guard_run" USING btree ("task_id","run_url");--> statement-breakpoint
CREATE INDEX "guard_run_task_order_idx" ON "guard_run" USING btree ("task_id","run_created_at" DESC NULLS LAST,"attempt" DESC NULLS LAST,"run_id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "guard_run_ran_at_idx" ON "guard_run" USING btree ("ran_at");--> statement-breakpoint
CREATE INDEX "guard_run_bug_task_idx" ON "guard_run" USING btree ("bug_task_id") WHERE "guard_run"."bug_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "card_meta_permanence_due_idx" ON "card_meta" USING btree ("workspace_id","next_due_at") WHERE "card_meta"."permanence" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "card_meta" ADD CONSTRAINT "card_meta_permanence_check" CHECK ("card_meta"."permanence" IN ('check', 'periodic', 'focus', 'accepted'));--> statement-breakpoint
-- R-105: a change of category goes to the history like any card field.
-- next_due_at stays out: the scheduler moves it on every episode.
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
		'permanenceParams', m."permanence_params"
	);
$$ LANGUAGE sql STABLE;--> statement-breakpoint
-- The defaults of a card without a row carry the new keys too: a missing key
-- reads as SQL NULL, not JSON null, and every first write would log them.
CREATE OR REPLACE FUNCTION "t_boards_card_meta_history"() RETURNS trigger AS $$
DECLARE
	changed jsonb := "t_boards_diff"(
		CASE WHEN TG_OP = 'UPDATE' THEN "t_boards_card_meta_fields"(OLD)
		ELSE '{"kind":"task","severity":null,"backlogId":null,"halfBaked":false,"report":null,"notionPageId":null,"notionStatus":null,"executor":null,"branch":null,"pullRequests":[],"files":[],"tokens":null,"costUsd":null,"contextPack":null,"permanence":null,"permanenceParams":null}'::jsonb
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
