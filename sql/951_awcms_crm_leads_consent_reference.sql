-- crm_leads -- the opaque consent REFERENCE of a lead (Issue #1676, ADR-0153 N3,
-- owner decision of 6 December 2026).
--
-- ## What this is, and what it is not
--
-- The consent authority (the product that owns the person's consent, ADR-0148
-- section 2.5) tells `crm_leads` WHICH consent record concerns a lead, by an
-- OPAQUE reference it issued, through the `lead_consent_reference` port
-- (`_shared/ports/lead-consent-reference-port.ts`). The module stores that
-- reference and nothing else. It never stores a consent status, a purpose, a
-- channel, a grant or a withdrawal, never derives one, and never decides that a
-- lead may be contacted (ADR-0153 N3, L1, L11): there is no status column and
-- the `contactable` flag the ADR once sketched is NOT built.
--
-- ## Where it lives
--
-- Five nullable columns on `awcms_crm_leads`, in the row they describe:
--
-- - `consent_ref`             the opaque reference (NULL = the authority cleared it)
-- - `consent_ref_authority`   which authority wrote it (a bounded code)
-- - `consent_ref_change_ref`  the authority's own id of this change: the replay key
-- - `consent_ref_occurred_at` when the authority says it changed: the watermark
--                             that refuses an older, late-delivered change
-- - `consent_ref_recorded_at` when this module stored it
--
-- One reference per lead (the authority is one per tenant); the history of
-- changes is the audit trail and the outbox, not rows. The columns are all NULL
-- until an authority writes, and move together (the CHECK below).
--
-- ## The reference is opaque, but only by contract
--
-- It is stored in clear, like the conversion evidence reference and the
-- milestone evidence reference, and the format CHECK (the platform's usual
-- opaque-id shape) cannot tell an opaque id from a phone number or a national
-- identifier. So it is treated as personal data on ERASURE: an anonymised lead
-- carries none of the five columns, in the application path AND in the
-- database, for every writer including the retention sweep (below).
--
-- ## Erasure is enforced by the database
--
-- `awcms_crm_leads_consent_ref_erasure` is a BEFORE trigger that nulls the five
-- columns of any row that is written as `anonymized`, and the CHECK
-- `awcms_crm_leads_consent_ref_anonymized` refuses an anonymised row that still
-- carries them. The trigger needs no privilege of its own and no SECURITY
-- DEFINER: a BEFORE trigger changes the row being written, and PostgreSQL
-- checks column privileges only against the columns an UPDATE names. That is
-- why the lead retention sweep of `sql/981` (a definer function with column
-- grants and pinned floors) clears the reference WITHOUT being replaced, and no
-- grant or policy of that function changes in this migration.
--
-- ## Privileges and RLS
--
-- Nothing changes: the columns are covered by the table's existing tenant
-- isolation (ENABLE + FORCE ROW LEVEL SECURITY) and by its existing grants
-- (`awcms_app` keeps SELECT, INSERT and UPDATE, no DELETE; `awcms_worker` and
-- the intake, retainer and dispatcher roles hold column-scoped grants that do
-- not name the new columns, so they can neither read nor write them).
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

-- One statement per column: the subject-data registry check reads the schema
-- from `ALTER TABLE ... ADD COLUMN` statements and sees one column per statement.
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS consent_ref text;
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS consent_ref_authority text;
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS consent_ref_change_ref text;
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS consent_ref_occurred_at timestamptz;
ALTER TABLE awcms_crm_leads ADD COLUMN IF NOT EXISTS consent_ref_recorded_at timestamptz;

-- The shapes: the platform's opaque-reference pattern (the same one the
-- milestone evidence reference and the conversion evidence reference use) and
-- a lowercase authority code.
ALTER TABLE awcms_crm_leads
  ADD CONSTRAINT awcms_crm_leads_consent_ref_format
    CHECK (
      (consent_ref IS NULL OR consent_ref ~ '^[A-Za-z0-9._:-]{1,128}$')
      AND (consent_ref_change_ref IS NULL
           OR consent_ref_change_ref ~ '^[A-Za-z0-9._:-]{1,128}$')
      AND (consent_ref_authority IS NULL
           OR consent_ref_authority ~ '^[a-z][a-z0-9_.-]{1,62}$')
    );

-- The columns move together: either no authority has ever written (all NULL),
-- or one has, and then who, which change, when it happened and when it was
-- stored are all known. The reference itself may be NULL (the authority cleared
-- it); the change stays so a replay and a late older change are still refused.
ALTER TABLE awcms_crm_leads
  ADD CONSTRAINT awcms_crm_leads_consent_ref_shape
    CHECK (
      (consent_ref IS NULL
       AND consent_ref_authority IS NULL
       AND consent_ref_change_ref IS NULL
       AND consent_ref_occurred_at IS NULL
       AND consent_ref_recorded_at IS NULL)
      OR (consent_ref_authority IS NOT NULL
          AND consent_ref_change_ref IS NOT NULL
          AND consent_ref_occurred_at IS NOT NULL
          AND consent_ref_recorded_at IS NOT NULL)
    );

-- An anonymised lead carries no reference, whoever wrote the row.
ALTER TABLE awcms_crm_leads
  ADD CONSTRAINT awcms_crm_leads_consent_ref_anonymized
    CHECK (status <> 'anonymized' OR consent_ref_authority IS NULL);

CREATE OR REPLACE FUNCTION awcms_crm_leads_consent_ref_erasure()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  -- Fires only for a row written as `anonymized` (the WHEN clause of the
  -- trigger). It changes the row being written; it reads and writes no other.
  NEW.consent_ref := NULL;
  NEW.consent_ref_authority := NULL;
  NEW.consent_ref_change_ref := NULL;
  NEW.consent_ref_occurred_at := NULL;
  NEW.consent_ref_recorded_at := NULL;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_crm_leads_consent_ref_erasure
  BEFORE INSERT OR UPDATE ON awcms_crm_leads
  FOR EACH ROW
  WHEN (NEW.status = 'anonymized')
  EXECUTE FUNCTION awcms_crm_leads_consent_ref_erasure();

COMMENT ON COLUMN awcms_crm_leads.consent_ref IS
  'Issue #1676 / ADR-0153 N3 -- the OPAQUE consent reference an authority wrote through the lead_consent_reference port. Never a status. NULL = cleared. Erased with the lead.';
COMMENT ON COLUMN awcms_crm_leads.consent_ref_authority IS
  'Issue #1676 -- the code of the consent authority that wrote consent_ref.';
COMMENT ON COLUMN awcms_crm_leads.consent_ref_change_ref IS
  'Issue #1676 -- the authority''s own id of the last change: the replay key.';
COMMENT ON COLUMN awcms_crm_leads.consent_ref_occurred_at IS
  'Issue #1676 -- when the authority says the last change happened: an older change delivered late is refused.';
COMMENT ON COLUMN awcms_crm_leads.consent_ref_recorded_at IS
  'Issue #1676 -- when crm_leads stored the last change.';
