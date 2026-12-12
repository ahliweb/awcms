-- Issue #1818 / ADR-0185 slice S2 (audit follow-up MEDIUM-1) -- validate the four
-- keys of sql/796. A separate file, so the scan runs under the weaker
-- SHARE UPDATE EXCLUSIVE lock and not inside the transaction that dropped the
-- old keys (the convention of sql/540 and sql/542). Forward-only.

ALTER TABLE awcms_omes_operation_requests
  VALIDATE CONSTRAINT awcms_omes_operation_requests_workflow_instance_id_fkey;
ALTER TABLE awcms_omes_operation_requests
  VALIDATE CONSTRAINT awcms_omes_operation_requests_instance_tenant_fk;
ALTER TABLE awcms_omes_ai_egress_approvals
  VALIDATE CONSTRAINT awcms_omes_ai_egress_approvals_workflow_instance_id_fkey;
ALTER TABLE awcms_omes_ai_egress_approvals
  VALIDATE CONSTRAINT awcms_omes_egress_approvals_instance_tenant_fk;
