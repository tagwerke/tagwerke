-- AGENT_SEARCH_PLAN S1.1: indexes for GET /api/tasks?q=… (server/lib/taskSearch.ts).
-- pg_trgm is a trusted extension (Postgres 13+), so the database owner can create it without
-- superuser. Text terms are ILIKE '%term%' on exactly the indexed expression below.

CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE INDEX "task_comments_body_trgm_idx" ON "task_comments" USING gin ("body" gin_trgm_ops) WHERE "task_comments"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_search_trgm_idx" ON "tasks" USING gin ((coalesce("text", '') || ' ' || coalesce("description", '')) gin_trgm_ops) WHERE "tasks"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_home_due_idx" ON "tasks" USING btree ("home_tab_id","date") WHERE "tasks"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_home_updated_idx" ON "tasks" USING btree ("home_tab_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "tasks"."deleted_at" IS NULL;