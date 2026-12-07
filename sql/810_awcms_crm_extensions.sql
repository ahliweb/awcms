-- crm_leads -- typed extensions, NON-PII only (Issue #1679, ADR-0153 section 3
-- and open question O9).
--
-- ## What an extension is
--
-- A tenant may declare extra typed fields on its leads (a key, a label, a type
-- from `text`, `number`, `date`, `boolean`, `enum`, a length cap for text and
-- the allowed values of an enum) and then set a value per lead. The declaration
-- is `extension_field`, the value is `lead_extension` (ADR-0153 data model).
-- Both are tenant DATA: nothing is seeded.
--
-- ## O9: no `pii` extension in v1 (fail-closed)
--
-- The ADR gives a declaration a `pii` flag and keeps a `pii` value as ciphertext
-- with a mask, subject to open question O9 ("allowed in v1, or forbidden until
-- a DPIA exists?"). The owner has not decided O9; the recommendation is
-- FORBIDDEN, and that is what is built. `pii` is stored so the day O9 is decided
-- the flag already exists, but `awcms_crm_extension_fields_no_pii_check` makes
-- the database refuse a declaration that carries it, for every role. Lifting the
-- ban is a deliberate migration (drop that CHECK, add the ciphertext shape), not
-- a data change. The application refuses it first (`422 PII_EXTENSION_NOT_ALLOWED`).
--
-- ## Bounded values
--
-- A value is stored in a typed column (never JSON): text up to the declared cap
-- (at most 200 characters), a number (at most 10^12 in magnitude), a date, a
-- boolean, or an enum member. The insert/update trigger below checks the value
-- against its declaration in the database too, so a second writer cannot store
-- a string in a number field or an enum value nobody declared.
--
-- ## The declaration is fixed once made
--
-- Only the label and the status (`active` / `archived`) can change; the key, the
-- type, the cap, the enum values and the `pii` flag are fixed for every role (a
-- trigger, so the owner is bound too), because values already stored were
-- validated against them. A field is archived, never deleted.
--
-- ## Clearing a value, erasure
--
-- A value is cleared by setting its typed column to NULL (no DELETE: `awcms_app`
-- has none on the lead tables); a row with every value NULL means "no value".
-- Anonymising the lead clears every value of the lead in the same transaction:
-- a text value is whatever the staff typed, so it is erased with the person even
-- though the field is declared non-PII.
--
-- ## RLS / GRANT
--
-- Tenant-scoped, ENABLE + FORCE ROW LEVEL SECURITY with the standard policy and
-- composite `(tenant_id, ...)` foreign keys. `awcms_app` may not DELETE or
-- TRUNCATE either table; `awcms_worker` holds nothing.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE TABLE IF NOT EXISTS awcms_crm_extension_fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  key text NOT NULL,
  label text NOT NULL,
  field_type text NOT NULL,
  -- Text only: the longest value, 1 to 200.
  max_length integer,
  -- Enum only: the allowed values, 1 to 20 distinct codes (shape checked by the trigger).
  enum_values text[],
  -- ADR-0153's `pii` flag. Forbidden in v1 (O9): see the header.
  pii boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  CONSTRAINT awcms_crm_extension_fields_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_crm_extension_fields_created_by_fk
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_extension_fields_updated_by_fk
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_extension_fields_key_check
    CHECK (key ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT awcms_crm_extension_fields_label_check
    CHECK (btrim(label) <> '' AND char_length(label) <= 120),
  CONSTRAINT awcms_crm_extension_fields_type_check
    CHECK (field_type IN ('text', 'number', 'date', 'boolean', 'enum')),
  CONSTRAINT awcms_crm_extension_fields_max_length_check
    CHECK (
      (field_type = 'text' AND max_length BETWEEN 1 AND 200)
      OR (field_type <> 'text' AND max_length IS NULL)
    ),
  CONSTRAINT awcms_crm_extension_fields_enum_values_check
    CHECK (
      (field_type = 'enum' AND enum_values IS NOT NULL
        AND cardinality(enum_values) BETWEEN 1 AND 20)
      OR (field_type <> 'enum' AND enum_values IS NULL)
    ),
  -- O9, fail-closed: a `pii` extension is refused until the owner decides it.
  CONSTRAINT awcms_crm_extension_fields_no_pii_check CHECK (pii = false),
  CONSTRAINT awcms_crm_extension_fields_status_check
    CHECK (status IN ('active', 'archived')),
  CONSTRAINT awcms_crm_extension_fields_version_check CHECK (version >= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS awcms_crm_extension_fields_key_key
  ON awcms_crm_extension_fields (tenant_id, key);

CREATE INDEX IF NOT EXISTS awcms_crm_extension_fields_created_by_idx
  ON awcms_crm_extension_fields (tenant_id, created_by)
  WHERE created_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS awcms_crm_extension_fields_updated_by_idx
  ON awcms_crm_extension_fields (tenant_id, updated_by)
  WHERE updated_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS awcms_crm_lead_extensions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  lead_id uuid NOT NULL,
  field_id uuid NOT NULL,
  -- Exactly one of these holds the value; none means "no value" (cleared).
  -- `text` and `enum` fields use value_text.
  value_text text,
  value_number numeric,
  value_date date,
  value_boolean boolean,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  CONSTRAINT awcms_crm_lead_extensions_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_crm_lead_extensions_lead_field_key
    UNIQUE (tenant_id, lead_id, field_id),
  CONSTRAINT awcms_crm_lead_extensions_lead_fk
    FOREIGN KEY (tenant_id, lead_id)
    REFERENCES awcms_crm_leads (tenant_id, id),
  CONSTRAINT awcms_crm_lead_extensions_field_fk
    FOREIGN KEY (tenant_id, field_id)
    REFERENCES awcms_crm_extension_fields (tenant_id, id),
  CONSTRAINT awcms_crm_lead_extensions_updated_by_fk
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_lead_extensions_one_value_check
    CHECK (num_nonnulls(value_text, value_number, value_date, value_boolean) <= 1),
  CONSTRAINT awcms_crm_lead_extensions_text_check
    CHECK (value_text IS NULL OR (btrim(value_text) <> '' AND char_length(value_text) <= 200)),
  CONSTRAINT awcms_crm_lead_extensions_number_check
    CHECK (value_number IS NULL OR abs(value_number) <= 1000000000000)
);

-- A lead's values (the list), and the lead FK's index: the unique key
-- (tenant_id, lead_id, field_id) already leads with the lead columns, so it
-- serves both. The field FK needs its own.
CREATE INDEX IF NOT EXISTS awcms_crm_lead_extensions_field_idx
  ON awcms_crm_lead_extensions (tenant_id, field_id);

CREATE INDEX IF NOT EXISTS awcms_crm_lead_extensions_updated_by_idx
  ON awcms_crm_lead_extensions (tenant_id, updated_by)
  WHERE updated_by IS NOT NULL;

-- The declaration is fixed once made: only the label and the status change.
-- It also checks the SHAPE of the enum values, which a CHECK cannot (a
-- subquery), on insert as well as update.
CREATE OR REPLACE FUNCTION awcms_crm_extension_fields_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'awcms_crm_extension_fields rows are never removed: archive the field instead'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.enum_values IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM unnest(NEW.enum_values) AS v
      WHERE v IS NULL OR v !~ '^[a-z0-9_-]{1,40}$'
    ) OR (
      SELECT count(DISTINCT v) FROM unnest(NEW.enum_values) AS v
    ) <> cardinality(NEW.enum_values) THEN
      RAISE EXCEPTION 'enum values must be distinct codes of 1 to 40 characters from a-z, 0-9, _ and -'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND (
       NEW.id <> OLD.id
       OR NEW.tenant_id <> OLD.tenant_id
       OR NEW.key <> OLD.key
       OR NEW.field_type <> OLD.field_type
       OR NEW.max_length IS DISTINCT FROM OLD.max_length
       OR NEW.enum_values IS DISTINCT FROM OLD.enum_values
       OR NEW.pii <> OLD.pii
       OR NEW.created_at <> OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
     ) THEN
    RAISE EXCEPTION 'an extension field keeps its key, type, cap, enum values and pii flag for good; only the label and the status change'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_crm_extension_fields_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_crm_extension_fields
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_extension_fields_guard();

-- A value is checked against its declaration in the database too: the typed
-- column that matches the field's type, within its cap or its enum, on an ACTIVE
-- field. Clearing (every column NULL) is always allowed, including on an
-- archived field and by the erasure of the lead.
CREATE OR REPLACE FUNCTION awcms_crm_lead_extensions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  f_type text;
  f_max integer;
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

  SELECT field_type, max_length, enum_values, pii, status
    INTO f_type, f_max, f_enum, f_pii, f_status
  FROM awcms_crm_extension_fields
  WHERE tenant_id = NEW.tenant_id AND id = NEW.field_id;

  IF f_status IS DISTINCT FROM 'active' OR f_pii THEN
    RAISE EXCEPTION 'a value can only be set on an active, non-pii extension field'
      USING ERRCODE = '23514';
  END IF;

  IF NOT (
    (f_type = 'text' AND NEW.value_text IS NOT NULL
       AND char_length(NEW.value_text) <= f_max)
    OR (f_type = 'enum' AND NEW.value_text IS NOT NULL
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

CREATE TRIGGER awcms_crm_lead_extensions_guard
  BEFORE INSERT OR UPDATE ON awcms_crm_lead_extensions
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_lead_extensions_guard();

-- No role may remove a value row either: it is cleared in place.
CREATE TRIGGER awcms_crm_lead_extensions_no_delete
  BEFORE DELETE ON awcms_crm_lead_extensions
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_leads_immutable_row_guard();

COMMENT ON TABLE awcms_crm_extension_fields IS
  'Issue #1679 / ADR-0153 -- a tenant-declared typed extension field of a lead. Non-PII only (O9, fail-closed: CHECK pii = false). Fixed once made except label and status; archived, never deleted.';
COMMENT ON TABLE awcms_crm_lead_extensions IS
  'Issue #1679 / ADR-0153 -- the value of an extension field on a lead, in a typed column validated against its declaration (also by trigger). Cleared in place (NULL); erased with the lead''s anonymisation.';

ALTER TABLE awcms_crm_extension_fields ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_extension_fields FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_crm_extension_fields_tenant_isolation
  ON awcms_crm_extension_fields
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_crm_extension_fields FROM awcms_app;
REVOKE ALL ON awcms_crm_extension_fields FROM awcms_worker;

ALTER TABLE awcms_crm_lead_extensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_lead_extensions FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_crm_lead_extensions_tenant_isolation
  ON awcms_crm_lead_extensions
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_crm_lead_extensions FROM awcms_app;
REVOKE ALL ON awcms_crm_lead_extensions FROM awcms_worker;
