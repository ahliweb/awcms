-- Composite tenant-scoped foreign keys, phase 1 (Issue #1640, step 2 of 3;
-- needs sql/540, validated by sql/542).
--
-- Nine keys between tenant-scoped tables of DIFFERENT modules. Each gains a
-- twin `(tenant_id, col) -> parent (tenant_id, id)` so the database, not only
-- the application, refuses a row that names another tenant's parent.
--
--   child.col -> parent                                           on delete
--   awcms_abac_decision_logs.tenant_user_id -> awcms_tenant_users          no action
--   awcms_engagement_source_domains.tenant_domain_id -> awcms_tenant_domains no action
--   awcms_hr_attendance_corrections.workflow_instance_id -> awcms_workflow_instances no action
--   awcms_news_portal_ad_placements.media_object_id -> awcms_news_media_objects no action
--   awcms_omes_ai_egress_approvals.requested_by_tenant_user_id -> awcms_tenant_users set null (col)
--   awcms_omes_ai_egress_approvals.workflow_instance_id -> awcms_workflow_instances set null (col)
--   awcms_omes_operation_requests.workflow_instance_id -> awcms_workflow_instances set null (col)
--   awcms_visit_events.identity_id -> awcms_identities                     no action
--   awcms_visitor_sessions.identity_id -> awcms_identities                 no action
--
-- The ON DELETE action of each existing single-column key is copied. Where it
-- is SET NULL the new key nulls ONLY the reference column (`SET NULL (col)`,
-- PostgreSQL 15+, precedent sql/318); a bare SET NULL would try to null
-- `tenant_id` too and fail its NOT NULL. A NULL reference column is not checked
-- (MATCH SIMPLE), so the nullable columns keep their "no parent" meaning.
--
-- The single-column keys are NOT dropped here. They stay for one release as the
-- fallback (Issue #1640 plan); the ledger
-- `scripts/lib/tenant-scoped-fk-ledger.ts` therefore still lists them.
--
-- ## Locks
--
-- Every key is added NOT VALID, so there is no table scan: each takes SHARE ROW
-- EXCLUSIVE on the child and the parent for a catalog change only, and from this
-- point new and updated child rows are checked. The locks are held until the end
-- of this file's transaction (the runner wraps the file), bounded by the
-- runner's `lock_timeout` (5s); a timeout rolls the whole file back. Tables
-- locked: the nine children above and the parents awcms_tenant_users,
-- awcms_tenant_domains, awcms_workflow_instances, awcms_news_media_objects,
-- awcms_identities. The expensive part, checking existing rows, is deliberately
-- left to sql/542 so that its lighter lock is not stacked on these.
--
-- ## Rollback
--
-- Forward-only by repo rule. To undo this step by hand, drop the nine
-- constraints named below (the single-column keys are still in place, so
-- nothing is left unprotected against a missing parent). Do this BEFORE
-- dropping a sql/540 parent key.
ALTER TABLE awcms_abac_decision_logs
  ADD CONSTRAINT awcms_abac_decision_logs_tenant_user_tenant_fk
  FOREIGN KEY (tenant_id, tenant_user_id)
  REFERENCES awcms_tenant_users (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_engagement_source_domains
  ADD CONSTRAINT awcms_engagement_source_domains_domain_tenant_fk
  FOREIGN KEY (tenant_id, tenant_domain_id)
  REFERENCES awcms_tenant_domains (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_hr_attendance_corrections
  ADD CONSTRAINT awcms_hr_attendance_corrections_instance_tenant_fk
  FOREIGN KEY (tenant_id, workflow_instance_id)
  REFERENCES awcms_workflow_instances (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_news_portal_ad_placements
  ADD CONSTRAINT awcms_news_portal_ad_placements_media_tenant_fk
  FOREIGN KEY (tenant_id, media_object_id)
  REFERENCES awcms_news_media_objects (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_omes_ai_egress_approvals
  ADD CONSTRAINT awcms_omes_egress_approvals_requester_tenant_fk
  FOREIGN KEY (tenant_id, requested_by_tenant_user_id)
  REFERENCES awcms_tenant_users (tenant_id, id)
  ON DELETE SET NULL (requested_by_tenant_user_id)
  NOT VALID;

ALTER TABLE awcms_omes_ai_egress_approvals
  ADD CONSTRAINT awcms_omes_egress_approvals_instance_tenant_fk
  FOREIGN KEY (tenant_id, workflow_instance_id)
  REFERENCES awcms_workflow_instances (tenant_id, id)
  ON DELETE SET NULL (workflow_instance_id)
  NOT VALID;

ALTER TABLE awcms_omes_operation_requests
  ADD CONSTRAINT awcms_omes_operation_requests_instance_tenant_fk
  FOREIGN KEY (tenant_id, workflow_instance_id)
  REFERENCES awcms_workflow_instances (tenant_id, id)
  ON DELETE SET NULL (workflow_instance_id)
  NOT VALID;

ALTER TABLE awcms_visit_events
  ADD CONSTRAINT awcms_visit_events_identity_tenant_fk
  FOREIGN KEY (tenant_id, identity_id)
  REFERENCES awcms_identities (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_visitor_sessions
  ADD CONSTRAINT awcms_visitor_sessions_identity_tenant_fk
  FOREIGN KEY (tenant_id, identity_id)
  REFERENCES awcms_identities (tenant_id, id)
  NOT VALID;
