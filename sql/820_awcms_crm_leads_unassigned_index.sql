-- crm_leads -- partial index for the `unassigned` owner filter (Issue #1673).
--
-- `GET /leads?unassigned=true`, the list screen's "Unassigned" owner filter and
-- the per-stage counts over the same filter ask for the leads that have NO
-- owner. `awcms_crm_leads_owner_idx` (sql/342) holds exactly the leads that DO
-- have one (`WHERE owner_tenant_user_id IS NOT NULL`), so it cannot serve them,
-- and `awcms_crm_leads_pipeline_category_idx` serves a pipeline's WHOLE live set.
-- Measured on a tenant of 10,040 leads with `enable_seqscan` ON
-- (`tests/integration/crm-leads-list-filters-budget.integration.test.ts`): before
-- this index the unassigned statements scanned the leads table; with it they read
-- a few times the rows they return.
--
-- The key leads with `(tenant_id, pipeline_id, ...)` like the list index it
-- mirrors, so a scope-CONFINED caller's `pipeline_id = ANY(covered)` (ADR-0181
-- section 5) prunes to its own pipelines' unassigned leads instead of walking
-- every other scope's newer ones. The predicate is the literal pair
-- `deleted_at IS NULL AND owner_tenant_user_id IS NULL`, which the statements
-- write as literals (a boolean parameter would hide it from the planner).
--
-- Only live, owner-less rows are indexed, so it stays small: assigning a lead
-- removes it from the index.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.
CREATE INDEX IF NOT EXISTS awcms_crm_leads_unassigned_idx
  ON awcms_crm_leads (tenant_id, pipeline_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL AND owner_tenant_user_id IS NULL;
