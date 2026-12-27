-- crm_leads -- the attempts of one person to reveal a lead's contact (Issue
-- #2336, ADR-0153 addendum of 26 December 2026).
--
-- ## What it is for
--
-- The owner decided on 26 December 2026: a person may ask for at most 30 contact
-- values in 60 minutes, and the next request is really refused. The count lives
-- in PostgreSQL and not in the shared rate limiter, because that one falls back
-- to a counter per process when Redis is away, and would then let more through.
--
-- One row per person and tenant. `attempted_at` holds the times of the attempts
-- of the last 60 minutes (older ones are dropped when the next attempt is
-- counted), so the limit is a rolling hour and not a clock hour. The statement
-- that adds an attempt also decides, under the row's lock, that there is room
-- (`contact-reveal.ts`); the CHECK is the second line.
--
-- `refusal_audited_at` is when the last refusal was written to the audit trail:
-- one row per person per hour, so a client that keeps asking cannot fill it.
--
-- ## Personal data
--
-- The times a staff member asked, and nothing else: no lead, no contact point,
-- no value. Both columns can be NULL so that the generic erasure of a person
-- (ADR-0094) can empty them.
--
-- ## RLS / GRANT
--
-- Tenant-scoped, ENABLE + FORCE ROW LEVEL SECURITY with the standard policy and
-- a composite foreign key to the person. `awcms_app` may not DELETE or TRUNCATE
-- (removing the row would give the person a new hour); `awcms_worker` holds
-- nothing (no job counts or reads attempts).
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE TABLE IF NOT EXISTS awcms_crm_lead_contact_reveal_budgets (
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  tenant_user_id uuid NOT NULL,
  attempted_at timestamptz[],
  refusal_audited_at timestamptz,
  CONSTRAINT awcms_crm_lead_contact_reveal_budgets_pkey
    PRIMARY KEY (tenant_id, tenant_user_id),
  CONSTRAINT awcms_crm_lead_contact_reveal_budgets_person_fk
    FOREIGN KEY (tenant_id, tenant_user_id)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_lead_contact_reveal_budgets_attempted_at_check
    CHECK (
      attempted_at IS NULL
      OR (
        cardinality(attempted_at) <= 30
        AND array_position(attempted_at, NULL) IS NULL
      )
    )
);

COMMENT ON TABLE awcms_crm_lead_contact_reveal_budgets IS
  'Issue #2336 -- when one person asked to reveal a lead''s contact value in the last 60 minutes (at most 30 times), and when the last refusal was audited. No lead, no contact point, no value.';

ALTER TABLE awcms_crm_lead_contact_reveal_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_lead_contact_reveal_budgets FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_crm_lead_contact_reveal_budgets_tenant_isolation
  ON awcms_crm_lead_contact_reveal_budgets
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_crm_lead_contact_reveal_budgets FROM awcms_app;
REVOKE ALL ON awcms_crm_lead_contact_reveal_budgets FROM awcms_worker;
