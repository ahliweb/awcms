-- Composite tenant-scoped foreign keys, phase 3: sync_storage, reporting,
-- theming and profile_identity (Issue #1640, step 2 of 3; needs sql/700 and
-- sql/174, validated by sql/702).
--
-- Ten keys between tenant-scoped tables of ONE module each. Each gains a twin
-- `(tenant_id, col) -> parent (tenant_id, id)` so the database, not only the
-- application, refuses a row that names another tenant's parent.
--
--   child.col -> parent
--   awcms_sync_inbox.node_id -> awcms_sync_nodes
--   awcms_sync_push_batches.node_id -> awcms_sync_nodes
--   awcms_sync_conflicts.node_id -> awcms_sync_nodes
--   awcms_object_sync_queue.node_id -> awcms_sync_nodes
--   awcms_reporting_export_runs.scheduled_export_id -> awcms_reporting_scheduled_exports
--   awcms_theming_tenant_state.active_version_id -> awcms_theming_config_versions
--   awcms_theming_preview_sessions.version_id -> awcms_theming_config_versions
--   awcms_profiles.merged_into_profile_id -> awcms_profiles
--   awcms_profile_identifiers.profile_id -> awcms_profiles
--   awcms_profile_entity_links.profile_id -> awcms_profiles
--
-- The ON DELETE action of every existing single-column key is NO ACTION (none
-- of them cascades or nulls), and the new keys copy it. A NULL reference column
-- is not checked (MATCH SIMPLE), so the three nullable ones
-- (awcms_profiles.merged_into_profile_id,
-- awcms_reporting_export_runs.scheduled_export_id and
-- awcms_theming_tenant_state.active_version_id) keep their "no parent" meaning.
-- awcms_profiles.merged_into_profile_id is a self-reference; it references the
-- `UNIQUE (tenant_id, id)` of the same table (sql/174).
--
-- Not in this phase: awcms_identities.profile_id -> awcms_profiles (identity
-- group, needs the production-copy rehearsal), the workflow, domain-events and
-- roles/access groups, and every key that leaves the ledger only with them.
-- The single-column keys are NOT dropped here: they stay for one release as the
-- fallback (Issue #1640 plan); dropping them is a follow-up migration after
-- this one has shipped.
--
-- ## Supporting indexes
--
-- No new index is added: every child column already has an index that leads
-- with the column or with `(tenant_id, column)` (verified against the migrated
-- catalog; `tests/integration/tenant-scoped-composite-fk-phase3.integration.test.ts`
-- pins it). That is the lookup PostgreSQL runs when a parent row is deleted or
-- re-keyed, so a second index per key would only add write cost.
--
-- ## Locks
--
-- Every key is added NOT VALID, so there is no table scan: each takes SHARE ROW
-- EXCLUSIVE on the child and the parent for a catalog change only, and from this
-- point new and updated child rows are checked. The locks are held until the end
-- of this file's transaction (the runner wraps the file), bounded by the
-- runner's `lock_timeout` (5s); a timeout rolls the whole file back. Tables
-- locked: awcms_sync_nodes, awcms_sync_inbox, awcms_sync_push_batches,
-- awcms_sync_conflicts, awcms_object_sync_queue,
-- awcms_reporting_scheduled_exports, awcms_reporting_export_runs,
-- awcms_theming_config_versions, awcms_theming_tenant_state,
-- awcms_theming_preview_sessions, awcms_profiles, awcms_profile_identifiers and
-- awcms_profile_entity_links. The expensive part, checking existing rows, is
-- deliberately left to sql/702 so that its lighter lock is not stacked on these.
--
-- ## Rollback
--
-- Forward-only by repo rule. To undo this step by hand, drop the ten
-- constraints named below (the single-column keys are still in place, so
-- nothing is left unprotected against a missing parent). Do this BEFORE
-- dropping a sql/700 parent key.
ALTER TABLE awcms_sync_inbox
  ADD CONSTRAINT awcms_sync_inbox_node_tenant_fk
  FOREIGN KEY (tenant_id, node_id)
  REFERENCES awcms_sync_nodes (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_sync_push_batches
  ADD CONSTRAINT awcms_sync_push_batches_node_tenant_fk
  FOREIGN KEY (tenant_id, node_id)
  REFERENCES awcms_sync_nodes (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_sync_conflicts
  ADD CONSTRAINT awcms_sync_conflicts_node_tenant_fk
  FOREIGN KEY (tenant_id, node_id)
  REFERENCES awcms_sync_nodes (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_object_sync_queue
  ADD CONSTRAINT awcms_object_sync_queue_node_tenant_fk
  FOREIGN KEY (tenant_id, node_id)
  REFERENCES awcms_sync_nodes (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_reporting_export_runs
  ADD CONSTRAINT awcms_reporting_export_runs_scheduled_export_tenant_fk
  FOREIGN KEY (tenant_id, scheduled_export_id)
  REFERENCES awcms_reporting_scheduled_exports (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_theming_tenant_state
  ADD CONSTRAINT awcms_theming_tenant_state_active_version_tenant_fk
  FOREIGN KEY (tenant_id, active_version_id)
  REFERENCES awcms_theming_config_versions (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_theming_preview_sessions
  ADD CONSTRAINT awcms_theming_preview_sessions_version_tenant_fk
  FOREIGN KEY (tenant_id, version_id)
  REFERENCES awcms_theming_config_versions (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_profiles
  ADD CONSTRAINT awcms_profiles_merged_into_tenant_fk
  FOREIGN KEY (tenant_id, merged_into_profile_id)
  REFERENCES awcms_profiles (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_profile_identifiers
  ADD CONSTRAINT awcms_profile_identifiers_profile_tenant_fk
  FOREIGN KEY (tenant_id, profile_id)
  REFERENCES awcms_profiles (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_profile_entity_links
  ADD CONSTRAINT awcms_profile_entity_links_profile_tenant_fk
  FOREIGN KEY (tenant_id, profile_id)
  REFERENCES awcms_profiles (tenant_id, id)
  NOT VALID;
