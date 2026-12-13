-- Issue #1818 / ADR-0185 slice S1 (expand) -- the indexes the purge eligibility
-- reads. Forward-only. Nothing in this slice deletes anything.
--
-- ## Referencer lookups
--
-- `awcms_workflow_instance_referenced` (sql/759) asks, per candidate instance,
-- whether any of four tables points at it. Three of them already index the
-- column (`sql/198` HR corrections, `sql/157` and `sql/160` OMES). The fourth,
-- `awcms_procurement_documents.approval_instance_id`, is a plain uuid with NO
-- foreign key and NO index (`sql/174`): without one every candidate would scan
-- the document table. The leading `tenant_id` matches the lookup the function
-- makes and the row-level policy adds.
--
-- ## Delegation window lookup (used from S4)
--
-- A delegation is the authority behind every `on_behalf_of` decision made under
-- it (ADR-0185 section 8), and decisions carry no delegation id, so the match is
-- on the person pair and the window. The partial index covers only the rows
-- that ARE delegated decisions.

CREATE INDEX IF NOT EXISTS awcms_procurement_documents_approval_instance_idx
  ON awcms_procurement_documents (tenant_id, approval_instance_id)
  WHERE approval_instance_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS awcms_workflow_decisions_on_behalf_idx
  ON awcms_workflow_decisions
    (tenant_id, on_behalf_of_tenant_user_id, decided_by_tenant_user_id, created_at)
  WHERE on_behalf_of_tenant_user_id IS NOT NULL;
