-- crm_leads -- typed extensions: the `text` type is REMOVED in v1 (Issue #1679,
-- ADR-0153 open question O9, owner decision 2026-12-07, audit finding M2).
--
-- ## Why
--
-- `sql/810` shipped an extension type `text` and said "non-PII, fail-closed" in
-- the same breath. Those two cannot both hold: a free-text value is whatever the
-- staff type, and a declaration's `pii: false` is the declarer's word, not a
-- property of what a person later pastes into the box (a phone number, a name, a
-- national identifier). The only way to keep "non-PII only" true is to have no
-- free-text extension at all. The owner decided it: an extension is an
-- enum, a number, a date or a boolean; free text stays in the lead's notes
-- (`sql/790`), which are bounded, erased with the lead and never copied to an
-- event, an audit row or a log.
--
-- ## What this migration does
--
-- 1. `field_type` no longer admits `text`: the database refuses a new `text`
--    declaration for every role (a CHECK, so the table owner is bound too).
-- 2. `value_text` is still the column an ENUM value is stored in, so it cannot be
--    forbidden outright; it can only be shaped like what an enum member is
--    (`^[a-z0-9_-]{1,40}$`, the very pattern `sql/810` enforces on a declared
--    member). The table itself therefore refuses a sentence, a name, an e-mail
--    or a number with spaces even when the guard TRIGGER is off or bypassed.
-- 3. The value trigger loses its `text` branch: a value is accepted only against
--    an active enum, number, date or boolean field.
-- 4. A `date` value is not before 1900-01-01 (audit L2: a year PostgreSQL cannot
--    hold used to be a 500 from the insert; the application now refuses it, and
--    the table says it too).
--
-- ## No data is touched
--
-- There is NO DML here. The module ships OFF and `sql/810` seeds nothing, so no
-- production row exists; the constraints are added `NOT VALID`, which enforces
-- them on every new or changed row without scanning (or failing on) a row that
-- an operator's development database may hold. A legacy `text` declaration, if
-- one exists, is inert: no value can be set on it (the trigger), the erasure of a
-- lead still clears whatever it held (setting NULL passes every constraint
-- below), and it cannot be edited further either (its row no longer satisfies
-- the type CHECK), which is the safe direction for a type that must not exist.
--
-- ## O9
--
-- Adding a text type back is a deliberate decision recorded against O9 in
-- ADR-0153 (it needs a DPIA-style answer on PII, not a flag): a new migration
-- widening the type CHECK and the value shape, never a data change.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER TABLE awcms_crm_extension_fields
  DROP CONSTRAINT IF EXISTS awcms_crm_extension_fields_type_check;

ALTER TABLE awcms_crm_extension_fields
  ADD CONSTRAINT awcms_crm_extension_fields_type_check
  CHECK (field_type IN ('number', 'date', 'boolean', 'enum')) NOT VALID;

ALTER TABLE awcms_crm_lead_extensions
  ADD CONSTRAINT awcms_crm_lead_extensions_value_text_shape_check
  CHECK (value_text IS NULL OR value_text ~ '^[a-z0-9_-]{1,40}$') NOT VALID;

ALTER TABLE awcms_crm_lead_extensions
  ADD CONSTRAINT awcms_crm_lead_extensions_value_date_floor_check
  CHECK (value_date IS NULL OR value_date >= DATE '1900-01-01') NOT VALID;

-- The value trigger of sql/810 without its `text` branch (a text value is no
-- longer a thing); everything else it says is unchanged.
CREATE OR REPLACE FUNCTION awcms_crm_lead_extensions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  f_type text;
  f_enum text[];
  f_pii boolean;
  f_status text;
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.id <> OLD.id
       OR NEW.tenant_id <> OLD.tenant_id
       OR NEW.lead_id <> OLD.lead_id
       OR NEW.field_id <> OLD.field_id
       OR NEW.created_at <> OLD.created_at
     ) THEN
    RAISE EXCEPTION 'a lead extension keeps its lead and its field for good'
      USING ERRCODE = '23514';
  END IF;

  IF num_nonnulls(NEW.value_text, NEW.value_number, NEW.value_date, NEW.value_boolean) = 0 THEN
    RETURN NEW;
  END IF;

  SELECT field_type, enum_values, pii, status
    INTO f_type, f_enum, f_pii, f_status
  FROM awcms_crm_extension_fields
  WHERE tenant_id = NEW.tenant_id AND id = NEW.field_id;

  IF f_status IS DISTINCT FROM 'active' OR f_pii THEN
    RAISE EXCEPTION 'a value can only be set on an active, non-pii extension field'
      USING ERRCODE = '23514';
  END IF;

  IF NOT (
    (f_type = 'enum' AND NEW.value_text IS NOT NULL
       AND NEW.value_text = ANY (f_enum))
    OR (f_type = 'number' AND NEW.value_number IS NOT NULL)
    OR (f_type = 'date' AND NEW.value_date IS NOT NULL)
    OR (f_type = 'boolean' AND NEW.value_boolean IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'the value does not match the declaration of its extension field'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON TABLE awcms_crm_extension_fields IS
  'Issue #1679 / ADR-0153 -- a tenant-declared typed extension field of a lead: number, date, boolean or enum (no free text since sql/822, owner decision 2026-12-07; free text stays in the notes). Non-PII only (O9, fail-closed: CHECK pii = false). Fixed once made except label and status; archived, never deleted.';
COMMENT ON COLUMN awcms_crm_lead_extensions.value_text IS
  'The member of an ENUM field only (sql/822: shaped like an enum code, never a sentence). Free text is not an extension.';
