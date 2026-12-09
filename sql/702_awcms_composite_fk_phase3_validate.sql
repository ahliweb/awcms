-- Validate the phase-3 composite tenant-scoped foreign keys of the sync_storage,
-- reporting, theming and profile_identity modules (Issue #1640, step 3 of 3;
-- keys added NOT VALID by sql/701).
--
-- A key added NOT VALID already checks every new and updated child row; this
-- step checks the rows that existed before it. It is a separate file on purpose:
-- the runner holds a file's locks to the end of its transaction, and VALIDATE
-- takes only SHARE UPDATE EXCLUSIVE on the child and ROW SHARE on the parent.
-- Neither blocks reads or writes, so on a live table the slow scan does not stop
-- traffic, as it would if it ran inside sql/701's stronger locks.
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
-- (awcms_sync_inbox, awcms_profile_identifiers) is not a data problem: run the
-- failing VALIDATE by hand without the limit, then rerun the migration (the
-- statement is a no-op on an already validated key).
--
-- ## Rollback
--
-- Forward-only by repo rule. VALIDATE has no inverse and needs none: dropping
-- the key (see sql/701) is the rollback of the whole phase.
ALTER TABLE awcms_sync_inbox
  VALIDATE CONSTRAINT awcms_sync_inbox_node_tenant_fk;

ALTER TABLE awcms_sync_push_batches
  VALIDATE CONSTRAINT awcms_sync_push_batches_node_tenant_fk;

ALTER TABLE awcms_sync_conflicts
  VALIDATE CONSTRAINT awcms_sync_conflicts_node_tenant_fk;

ALTER TABLE awcms_object_sync_queue
  VALIDATE CONSTRAINT awcms_object_sync_queue_node_tenant_fk;

ALTER TABLE awcms_reporting_export_runs
  VALIDATE CONSTRAINT awcms_reporting_export_runs_scheduled_export_tenant_fk;

ALTER TABLE awcms_theming_tenant_state
  VALIDATE CONSTRAINT awcms_theming_tenant_state_active_version_tenant_fk;

ALTER TABLE awcms_theming_preview_sessions
  VALIDATE CONSTRAINT awcms_theming_preview_sessions_version_tenant_fk;

ALTER TABLE awcms_profiles
  VALIDATE CONSTRAINT awcms_profiles_merged_into_tenant_fk;

ALTER TABLE awcms_profile_identifiers
  VALIDATE CONSTRAINT awcms_profile_identifiers_profile_tenant_fk;

ALTER TABLE awcms_profile_entity_links
  VALIDATE CONSTRAINT awcms_profile_entity_links_profile_tenant_fk;
