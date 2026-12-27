-- Issue #1698, ADR-0201 section 3 (owner decision of 27 December 2026).
--
-- A tenant's own row is kept until 10 years after the end of the financial year
-- in which the service ended, and nothing recorded when it ended. This records
-- it. It is written only by the platform action that ends service: a suspension
-- is not an end. Nothing is anonymized or purged here.
--
-- An ended tenant is `inactive`, which already stops service (ADR-0073), so the
-- CHECK ties the date to that status.

ALTER TABLE awcms_tenants
  ADD COLUMN IF NOT EXISTS service_ended_at timestamptz;

ALTER TABLE awcms_tenants
  ADD CONSTRAINT awcms_tenants_service_end_check
  CHECK (service_ended_at IS NULL OR status = 'inactive');

-- sql/1001: the runtime role updates named columns of this table only.
GRANT UPDATE (service_ended_at) ON awcms_tenants TO awcms_app;
