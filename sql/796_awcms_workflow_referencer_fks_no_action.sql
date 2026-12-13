-- Issue #1818 / ADR-0185 slice S2 (audit follow-up MEDIUM-1) -- the OMES keys to
-- a workflow instance stop nulling the column. Forward-only.
--
-- ## Why
--
-- `awcms_omes_operation_requests` and `awcms_omes_ai_egress_approvals` point at
-- an instance with `ON DELETE SET NULL` (sql/157, sql/160, sql/541). A purge that
-- deleted an instance an OMES row had JUST begun to reference would null "which
-- approval decided this" with no error. The purge looks before it deletes (sql/793
-- instance guard, sql/795), but a referencing row committed by another session in
-- the window between the look and the DELETE is a race, and a foreign key that
-- REFUSES is the control that does not depend on who looked when. HR's key
-- already is NO ACTION (sql/198, sql/541); this makes the OMES keys the same.
--
-- Nothing deletes an instance except the purge (sql/252, sql/793), so no code
-- relies on the SET NULL. Each key keeps its NAME and its columns; only the
-- action changes. The new key is NOT VALID here (no table scan under a lock) and
-- VALIDATED in the next file, the convention of sql/540 and sql/541.

ALTER TABLE awcms_omes_operation_requests
  DROP CONSTRAINT awcms_omes_operation_requests_workflow_instance_id_fkey;
ALTER TABLE awcms_omes_operation_requests
  ADD CONSTRAINT awcms_omes_operation_requests_workflow_instance_id_fkey
  FOREIGN KEY (workflow_instance_id)
  REFERENCES awcms_workflow_instances (id)
  NOT VALID;

ALTER TABLE awcms_omes_operation_requests
  DROP CONSTRAINT awcms_omes_operation_requests_instance_tenant_fk;
ALTER TABLE awcms_omes_operation_requests
  ADD CONSTRAINT awcms_omes_operation_requests_instance_tenant_fk
  FOREIGN KEY (tenant_id, workflow_instance_id)
  REFERENCES awcms_workflow_instances (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_omes_ai_egress_approvals
  DROP CONSTRAINT awcms_omes_ai_egress_approvals_workflow_instance_id_fkey;
ALTER TABLE awcms_omes_ai_egress_approvals
  ADD CONSTRAINT awcms_omes_ai_egress_approvals_workflow_instance_id_fkey
  FOREIGN KEY (workflow_instance_id)
  REFERENCES awcms_workflow_instances (id)
  NOT VALID;

ALTER TABLE awcms_omes_ai_egress_approvals
  DROP CONSTRAINT awcms_omes_egress_approvals_instance_tenant_fk;
ALTER TABLE awcms_omes_ai_egress_approvals
  ADD CONSTRAINT awcms_omes_egress_approvals_instance_tenant_fk
  FOREIGN KEY (tenant_id, workflow_instance_id)
  REFERENCES awcms_workflow_instances (tenant_id, id)
  NOT VALID;
