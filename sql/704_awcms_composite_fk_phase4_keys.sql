-- Composite tenant-scoped foreign keys, phase 4: identity_access roles/access,
-- email and omes (Issue #1640, step 2 of 3; needs sql/703 plus the existing
-- `UNIQUE (tenant_id, id)` of awcms_roles and awcms_tenant_users, validated by
-- sql/705).
--
-- Five keys between tenant-scoped tables of ONE module each. Each gains a twin
-- `(tenant_id, col) -> parent (tenant_id, id)` so the database, not only the
-- application, refuses a row that names another tenant's parent.
--
--   child.col -> parent                                          on delete
--   awcms_role_permissions.role_id -> awcms_roles                no action
--   awcms_access_assignments.role_id -> awcms_roles              no action
--   awcms_access_assignments.tenant_user_id -> awcms_tenant_users no action
--   awcms_email_delivery_attempts.message_id -> awcms_email_messages no action
--   awcms_omes_jobs.operation_request_id -> awcms_omes_operation_requests set null (col)
--
-- The ON DELETE action of each existing single-column key is copied. Where it
-- is SET NULL (awcms_omes_jobs.operation_request_id) the new key nulls ONLY the
-- reference column (`SET NULL (col)`, PostgreSQL 15+, precedent sql/541 and
-- sql/318); a bare SET NULL would try to null `tenant_id` too and fail its NOT
-- NULL. A NULL reference column is not checked (MATCH SIMPLE), so the nullable
-- column keeps its "no parent" meaning.
--
-- Not in this phase: the identity group (everything that references
-- awcms_identities, awcms_tenant_users.identity_id and
-- awcms_registration_requests.reviewed_by_tenant_user_id, which needs the
-- production-copy rehearsal), the workflow group and the domain-events group.
-- The single-column keys are NOT dropped here: they stay for one release as the
-- fallback (Issue #1640 plan); dropping them is a follow-up migration after
-- this one has shipped.
--
-- ## Supporting indexes
--
-- No new index is added: every child column already has an index that leads
-- with the column or with `(tenant_id, column)` (verified against the migrated
-- catalog; `tests/integration/tenant-scoped-composite-fk-phase4.integration.test.ts`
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
-- locked: awcms_role_permissions, awcms_access_assignments, awcms_roles,
-- awcms_tenant_users, awcms_email_delivery_attempts, awcms_email_messages,
-- awcms_omes_jobs and awcms_omes_operation_requests. awcms_roles and
-- awcms_tenant_users are read on every authorisation, so a lock held behind a
-- long transaction there is felt at once: the 5s `lock_timeout` is what stops a
-- queue forming. The expensive part, checking existing rows, is deliberately
-- left to sql/705 so that its lighter lock is not stacked on these.
--
-- ## Rollback
--
-- Forward-only by repo rule. To undo this step by hand, drop the five
-- constraints named below (the single-column keys are still in place, so
-- nothing is left unprotected against a missing parent). Do this BEFORE
-- dropping a sql/703 parent key.
ALTER TABLE awcms_role_permissions
  ADD CONSTRAINT awcms_role_permissions_role_tenant_fk
  FOREIGN KEY (tenant_id, role_id)
  REFERENCES awcms_roles (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_access_assignments
  ADD CONSTRAINT awcms_access_assignments_role_tenant_fk
  FOREIGN KEY (tenant_id, role_id)
  REFERENCES awcms_roles (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_access_assignments
  ADD CONSTRAINT awcms_access_assignments_tenant_user_tenant_fk
  FOREIGN KEY (tenant_id, tenant_user_id)
  REFERENCES awcms_tenant_users (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_email_delivery_attempts
  ADD CONSTRAINT awcms_email_delivery_attempts_message_tenant_fk
  FOREIGN KEY (tenant_id, message_id)
  REFERENCES awcms_email_messages (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_omes_jobs
  ADD CONSTRAINT awcms_omes_jobs_operation_request_tenant_fk
  FOREIGN KEY (tenant_id, operation_request_id)
  REFERENCES awcms_omes_operation_requests (tenant_id, id)
  ON DELETE SET NULL (operation_request_id)
  NOT VALID;
