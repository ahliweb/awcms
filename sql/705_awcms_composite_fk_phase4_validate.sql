-- Validate the phase-4 composite tenant-scoped foreign keys of the
-- identity_access roles/access group, the email module and the omes module
-- (Issue #1640, step 3 of 3; keys added NOT VALID by sql/704).
--
-- A key added NOT VALID already checks every new and updated child row; this
-- step checks the rows that existed before it. It is a separate file on purpose:
-- the runner holds a file's locks to the end of its transaction, and VALIDATE
-- takes only SHARE UPDATE EXCLUSIVE on the child and ROW SHARE on the parent.
-- Neither blocks reads or writes, so on a live table the slow scan does not stop
-- traffic, as it would if it ran inside sql/704's stronger locks.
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
-- ## Large tables
--
-- awcms_email_delivery_attempts is the one to watch: one row per send attempt
-- of every queued message, so it is by far the largest table here. A
-- `statement_timeout` (15 min, runner default) on it is not a data problem: run
-- the failing VALIDATE by hand without the limit, then rerun the migration (the
-- statement is a no-op on an already validated key). The other tables
-- (role grants, access assignments, omes jobs) are small.
--
-- ## Rollback
--
-- Forward-only by repo rule. VALIDATE has no inverse and needs none: dropping
-- the key (see sql/704) is the rollback of the whole phase.
ALTER TABLE awcms_role_permissions
  VALIDATE CONSTRAINT awcms_role_permissions_role_tenant_fk;

ALTER TABLE awcms_access_assignments
  VALIDATE CONSTRAINT awcms_access_assignments_role_tenant_fk;

ALTER TABLE awcms_access_assignments
  VALIDATE CONSTRAINT awcms_access_assignments_tenant_user_tenant_fk;

ALTER TABLE awcms_email_delivery_attempts
  VALIDATE CONSTRAINT awcms_email_delivery_attempts_message_tenant_fk;

ALTER TABLE awcms_omes_jobs
  VALIDATE CONSTRAINT awcms_omes_jobs_operation_request_tenant_fk;
