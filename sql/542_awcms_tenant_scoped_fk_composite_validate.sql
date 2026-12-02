-- Validate the phase-1 composite tenant-scoped foreign keys (Issue #1640,
-- step 3 of 3; keys added NOT VALID by sql/541).
--
-- A key added NOT VALID already checks every new and updated child row; this
-- step checks the rows that existed before it. It is a separate file on purpose:
-- the runner holds a file's locks to the end of its transaction, and VALIDATE
-- takes only SHARE UPDATE EXCLUSIVE on the child and ROW SHARE on the parent.
-- Neither blocks reads or writes, so on a live table the slow scan does not stop
-- traffic, as it would if it ran inside sql/541's stronger locks.
--
-- ## If a validation fails
--
-- The statement names the constraint and the failing row. The key stays NOT
-- VALID (still enforcing new writes) and this file rolls back; nothing else is
-- changed. A failure means some child row names a parent of ANOTHER tenant:
-- exactly the corruption the key exists to forbid. Find the rows as the table
-- owner (RLS hides them from the application role): select the child rows whose
-- reference column is not null and for which no parent row has the same id AND
-- the same tenant_id. Decide per row (repair, null the reference where the
-- column is nullable, or remove), then rerun `bun run db:migrate`. Do not drop
-- the key to get past it.
--
-- A `statement_timeout` (15 min, runner default) on a very large table
-- (awcms_abac_decision_logs, awcms_visit_events) is not a data problem: run the
-- failing VALIDATE by hand without the limit, then rerun the migration (the
-- statement is a no-op on an already validated key).
--
-- ## Rehearse before the identity phase
--
-- The identity phase of Issue #1640 puts keys of the same shape on far larger
-- tables. Rehearse sql/540-542 on a restored production copy first (restore
-- the verified backup of docs/awcms/database-migrations.md Step 0 into a
-- single-use database, create the roles first, run `bun run db:migrate` there)
-- and record the wall time of each statement, since they scale with row count.
--
-- ## Rollback
--
-- Forward-only by repo rule. VALIDATE has no inverse and needs none: dropping
-- the key (see sql/541) is the rollback of the whole phase.
ALTER TABLE awcms_abac_decision_logs
  VALIDATE CONSTRAINT awcms_abac_decision_logs_tenant_user_tenant_fk;

ALTER TABLE awcms_engagement_source_domains
  VALIDATE CONSTRAINT awcms_engagement_source_domains_domain_tenant_fk;

ALTER TABLE awcms_hr_attendance_corrections
  VALIDATE CONSTRAINT awcms_hr_attendance_corrections_instance_tenant_fk;

ALTER TABLE awcms_news_portal_ad_placements
  VALIDATE CONSTRAINT awcms_news_portal_ad_placements_media_tenant_fk;

ALTER TABLE awcms_omes_ai_egress_approvals
  VALIDATE CONSTRAINT awcms_omes_egress_approvals_requester_tenant_fk;

ALTER TABLE awcms_omes_ai_egress_approvals
  VALIDATE CONSTRAINT awcms_omes_egress_approvals_instance_tenant_fk;

ALTER TABLE awcms_omes_operation_requests
  VALIDATE CONSTRAINT awcms_omes_operation_requests_instance_tenant_fk;

ALTER TABLE awcms_visit_events
  VALIDATE CONSTRAINT awcms_visit_events_identity_tenant_fk;

ALTER TABLE awcms_visitor_sessions
  VALIDATE CONSTRAINT awcms_visitor_sessions_identity_tenant_fk;
