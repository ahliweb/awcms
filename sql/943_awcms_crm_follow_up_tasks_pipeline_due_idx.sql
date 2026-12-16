-- Issue #1813 / ADR-0183 section 6 -- the index the CONFINED task list reads.
-- Forward-only, idempotent. Nothing is changed or deleted.
--
-- A confined caller's page query is
--   tenant_id = $1 AND pipeline_id = ANY($2) ORDER BY due_at, id LIMIT n
-- where $2 is the (at most 25) pipelines the caller covers. The existing
-- `awcms_crm_follow_up_tasks_queue_idx (tenant_id, status, due_at, id)` serves
-- the tenant-wide list but cannot serve this predicate: with no `status` filter
-- the planner read the whole table (a sequential scan, measured with
-- `enable_seqscan` left ON, tests/integration/crm-follow-up-scope-query-budget
-- .integration.test.ts), so the cost followed the number of tasks of EVERY
-- brand instead of the covered ones.
--
-- The leading `(tenant_id, pipeline_id)` lets the planner read only the covered
-- pipelines' entries, already in `(due_at, id)` order within each. A row with a
-- NULL pipeline (the lead is gone, or the lookup failed) is visible to
-- tenant-wide staff only and is never read through `pipeline_id = ANY(...)`, so
-- the partial predicate keeps the index off those rows.

CREATE INDEX IF NOT EXISTS awcms_crm_follow_up_tasks_pipeline_due_idx
  ON awcms_crm_follow_up_tasks (tenant_id, pipeline_id, due_at, id)
  WHERE pipeline_id IS NOT NULL;
