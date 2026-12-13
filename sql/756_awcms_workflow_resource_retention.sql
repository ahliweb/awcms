-- Issue #1818 / ADR-0185 slice S1 (expand) -- the retention floor per governed
-- resource type. Forward-only. Nothing in this slice deletes anything.
--
-- ## What it is
--
-- A GLOBAL reference table (no `tenant_id`, no row-level security, like the
-- plan catalogue): the minimum number of months a workflow instance of a given
-- `resource_type` is kept after it completed. 24 months is what the owner
-- decided for "everything else", so a type with no row here gets 24. A floor can
-- only LENGTHEN (CHECK >= 24).
--
-- It is written ONLY by migrations. No application role holds any privilege on
-- it: a tenant must not be able to shorten the floor of the evidence its own
-- employment or tax obligations rest on. What a tenant legitimately needs ("keep
-- this for the audit") is the legal hold, which only lengthens.
--
-- ## Seed (owner decision of 7 December 2026, Issue #1818)
--
--   hr_attendance_correction  120 months  (upper edge of the financial_tax window)
--   procurement_document      120 months  (same)
--   omes_operation_request     24 months
--   omes_ai_egress_approval    24 months
--
-- Changing a value later is a migration, not an edit.

CREATE TABLE IF NOT EXISTS awcms_workflow_resource_retention (
  resource_type text PRIMARY KEY,
  min_retention_months integer NOT NULL,
  basis text NOT NULL,
  CONSTRAINT awcms_workflow_resource_retention_type_check
    CHECK (resource_type ~ '^[a-z][a-z0-9_]{0,99}$'),
  CONSTRAINT awcms_workflow_resource_retention_months_check
    CHECK (min_retention_months >= 24 AND min_retention_months <= 600),
  CONSTRAINT awcms_workflow_resource_retention_basis_check
    CHECK (char_length(btrim(basis)) BETWEEN 1 AND 500)
);

COMMENT ON TABLE awcms_workflow_resource_retention IS
  'Issue #1818, ADR-0185 section 6. Global, migration-written floor (months after completion) per workflow resource_type; unregistered types default to 24. No application role holds a privilege on it; a floor only lengthens.';

INSERT INTO awcms_workflow_resource_retention
  (resource_type, min_retention_months, basis)
VALUES
  ('hr_attendance_correction', 120,
   'ADR-0185, owner decision 2026-12-07: the approval of an attendance correction is employment and tax evidence; 3650 days is the upper edge of the repo financial_tax window.'),
  ('procurement_document', 120,
   'ADR-0185, owner decision 2026-12-07: the approval of a procurement document is financial evidence; 3650 days is the upper edge of the repo financial_tax window.'),
  ('omes_operation_request', 24,
   'ADR-0185, owner decision 2026-12-07: no obligation beyond the default.'),
  ('omes_ai_egress_approval', 24,
   'ADR-0185, owner decision 2026-12-07: no obligation beyond the default.')
ON CONFLICT (resource_type) DO NOTHING;

-- sql/019 default privileges would hand awcms_app full DML on a new table.
REVOKE ALL ON awcms_workflow_resource_retention FROM PUBLIC;
REVOKE ALL ON awcms_workflow_resource_retention FROM awcms_app;
REVOKE ALL ON awcms_workflow_resource_retention FROM awcms_worker;
