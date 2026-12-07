-- crm_leads -- a milestone's evidence reference can be ERASED with its lead
-- (Issue #1680, audit finding M1; ADR-0153 L7, ADR-0094).
--
-- ## The defect
--
-- `sql/800` made a recorded milestone APPEND-ONLY for every role and relied on a
-- contract ("the evidence reference is opaque: a document number, an invoice id,
-- never a phone number") that its own format CHECK cannot enforce: the pattern
-- `^[A-Za-z0-9._:-]{1,128}$` accepts a 16-digit national identifier and a phone
-- number. Such a value, once recorded, could never be removed, not even by the
-- data subject's erasure of the lead, because the shared append-only trigger
-- refused every UPDATE. A contract on the caller is not a control.
--
-- ## The change
--
-- ONE transition is now allowed on a recorded milestone, in the manner of the
-- staff notes (`sql/790`: "live to erased"): `evidence_ref` goes from a value to
-- NULL, and ONLY when the milestone's lead is anonymised (status `anonymized`,
-- which `anonymizeLead` writes before it calls this). Everything else is still
-- refused for every role, the table owner included: the type, the lead, the
-- time, the recorder, the recording stamp, a reference written (or written back)
-- after erasure, a statement that "erases" a row with nothing to erase, and every
-- DELETE. The milestone row itself is a non-personal funnel fact and stays.
--
-- Requiring the anonymised lead is the point of the guard: the transition exists
-- for the erasure of a person and for nothing else, so a bug or a second writer
-- cannot use the new UPDATE grant to rewrite the evidence of a live lead.
--
-- ## The grant
--
-- `awcms_app` gets table-level UPDATE back (it was revoked by `sql/800`), the
-- same shape as `awcms_crm_lead_notes`: the trigger below is what says which
-- change a row may undergo, and it binds the owner as well. (A column-level
-- grant would say the column and not the value, and the runtime-grant check of
-- `security:readiness` compares table-level privileges exactly.) The module
-- declares `UPDATE` for the table in `expectedPrivileges`, with this reason.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE OR REPLACE FUNCTION awcms_crm_lead_milestones_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'awcms_crm_lead_milestones rows are never removed: a milestone is an append-only fact'
      USING ERRCODE = '23514';
  END IF;

  -- The ONE change: the evidence reference of an anonymised lead's milestone
  -- goes to NULL. Every other column is compared, so nothing can ride along.
  IF OLD.evidence_ref IS NOT NULL
     AND NEW.evidence_ref IS NULL
     AND NEW.id = OLD.id
     AND NEW.tenant_id = OLD.tenant_id
     AND NEW.lead_id = OLD.lead_id
     AND NEW.milestone_type_id = OLD.milestone_type_id
     AND NEW.occurred_at = OLD.occurred_at
     AND NEW.recorded_at = OLD.recorded_at
     AND NEW.recorded_by IS NOT DISTINCT FROM OLD.recorded_by
     AND EXISTS (
       SELECT 1 FROM awcms_crm_leads l
       WHERE l.tenant_id = OLD.tenant_id AND l.id = OLD.lead_id
         AND l.status = 'anonymized'
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'awcms_crm_lead_milestones: a milestone is append-only; only the evidence reference of an anonymised lead''s milestone can change, to NULL'
    USING ERRCODE = '23514';
END;
$function$;

-- Replaces the trigger of sql/800 in place (same name, same events), so there is
-- still exactly one guard on the table and a pin on its name keeps holding.
CREATE OR REPLACE TRIGGER awcms_crm_lead_milestones_immutable
  BEFORE UPDATE OR DELETE ON awcms_crm_lead_milestones
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_lead_milestones_guard();

GRANT UPDATE ON awcms_crm_lead_milestones TO awcms_app;

COMMENT ON TABLE awcms_crm_lead_milestones IS
  'Issue #1680 / ADR-0153 -- a milestone recorded on a lead with a time and an evidence reference. Append-only for every role, except that the evidence reference goes to NULL when the lead is anonymised (sql/821, a trigger that binds the owner); inherits the lead''s business scope.';
