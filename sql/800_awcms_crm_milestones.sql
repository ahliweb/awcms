-- crm_leads -- business milestones (Issue #1680, ADR-0153 section 3).
--
-- ## What a milestone is
--
-- A milestone is a TENANT-DEFINED business code ("the lead did X") recorded on a
-- lead with a time and, when its type demands it, an evidence reference. The
-- codes are DATA created by the tenant through the `milestones.configure`
-- permission, never a column, a seed or a default (ADR-0153 L2, T-L1): this
-- migration seeds NOTHING.
--
-- Two tables, as the ADR's data model names them:
--
-- - `awcms_crm_milestone_types` (`milestone_type`): the tenant's catalogue. A
--   type is never deleted; it is ARCHIVED, which stops new records and keeps
--   every old one meaningful. Its code cannot change (a trigger, so the owner is
--   bound too).
-- - `awcms_crm_lead_milestones` (`lead_milestone`): a recorded milestone,
--   APPEND-ONLY (the same immutable-row guard as the source touches, `sql/344`):
--   a recording is a fact, and a mistaken one is answered by a later fact, not
--   by an edit.
--
-- ## Scope
--
-- A milestone type carries NO business scope: like the pipeline catalogue it is
-- configuration (ADR-0181 section 8) and holds no lead. A recorded milestone has
-- no scope of its own either: it inherits the lead's, which is the lead's
-- pipeline's (ADR-0181), so every route that reads or writes one decides the
-- caller's scope through the lead.
--
-- ## The evidence reference is opaque
--
-- `evidence_ref` is stored in clear like the conversion evidence reference, so
-- it must be an opaque id (a document number, an invoice id), never an e-mail, a
-- phone or a name; the format CHECK cannot tell an opaque id from a phone
-- number, which is a contract on the caller (see the module README).
--
-- ## RLS / GRANT
--
-- Tenant-scoped, ENABLE + FORCE ROW LEVEL SECURITY with the standard policy and
-- composite `(tenant_id, ...)` foreign keys, so a row can never point at another
-- tenant's row. `awcms_app` may not DELETE or TRUNCATE either table and may not
-- UPDATE the append-only one; `awcms_worker` holds nothing.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

CREATE TABLE IF NOT EXISTS awcms_crm_milestone_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  code text NOT NULL,
  label text NOT NULL,
  -- Whether recording this milestone needs an evidence reference.
  requires_evidence boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  CONSTRAINT awcms_crm_milestone_types_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_crm_milestone_types_created_by_fk
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_milestone_types_updated_by_fk
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_milestone_types_code_check
    CHECK (code ~ '^[a-z][a-z0-9_-]{1,39}$'),
  CONSTRAINT awcms_crm_milestone_types_label_check
    CHECK (btrim(label) <> '' AND char_length(label) <= 120),
  CONSTRAINT awcms_crm_milestone_types_status_check
    CHECK (status IN ('active', 'archived')),
  CONSTRAINT awcms_crm_milestone_types_version_check CHECK (version >= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS awcms_crm_milestone_types_code_key
  ON awcms_crm_milestone_types (tenant_id, code);

CREATE INDEX IF NOT EXISTS awcms_crm_milestone_types_created_by_idx
  ON awcms_crm_milestone_types (tenant_id, created_by)
  WHERE created_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS awcms_crm_milestone_types_updated_by_idx
  ON awcms_crm_milestone_types (tenant_id, updated_by)
  WHERE updated_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS awcms_crm_lead_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  lead_id uuid NOT NULL,
  milestone_type_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  -- An OPAQUE reference (see the header); NULL when the type needs none.
  evidence_ref text,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  recorded_by uuid,
  CONSTRAINT awcms_crm_lead_milestones_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_crm_lead_milestones_lead_fk
    FOREIGN KEY (tenant_id, lead_id)
    REFERENCES awcms_crm_leads (tenant_id, id),
  CONSTRAINT awcms_crm_lead_milestones_type_fk
    FOREIGN KEY (tenant_id, milestone_type_id)
    REFERENCES awcms_crm_milestone_types (tenant_id, id),
  CONSTRAINT awcms_crm_lead_milestones_recorded_by_fk
    FOREIGN KEY (tenant_id, recorded_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_crm_lead_milestones_evidence_ref_check
    CHECK (evidence_ref IS NULL OR evidence_ref ~ '^[A-Za-z0-9._:-]{1,128}$')
);

-- A lead's milestones, newest occurrence first (the list), and the lead FK's index.
CREATE INDEX IF NOT EXISTS awcms_crm_lead_milestones_lead_idx
  ON awcms_crm_lead_milestones (tenant_id, lead_id, occurred_at DESC, id DESC);

-- The type FK's index (also: "who recorded this type", should an archive ask).
CREATE INDEX IF NOT EXISTS awcms_crm_lead_milestones_type_idx
  ON awcms_crm_lead_milestones (tenant_id, milestone_type_id);

CREATE INDEX IF NOT EXISTS awcms_crm_lead_milestones_recorded_by_idx
  ON awcms_crm_lead_milestones (tenant_id, recorded_by)
  WHERE recorded_by IS NOT NULL;

-- A recorded milestone is a fact: append-only for every role (the shared guard
-- of sql/344 raises on any UPDATE or DELETE).
CREATE TRIGGER awcms_crm_lead_milestones_immutable
  BEFORE UPDATE OR DELETE ON awcms_crm_lead_milestones
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_leads_immutable_row_guard();

-- A milestone type's code and tenant are fixed for good; the label, the
-- evidence flag and the status are what a configurer may change.
CREATE OR REPLACE FUNCTION awcms_crm_milestone_types_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'awcms_crm_milestone_types rows are never removed: archive the type instead'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.id <> OLD.id
     OR NEW.tenant_id <> OLD.tenant_id
     OR NEW.code <> OLD.code
     OR NEW.created_at <> OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'a milestone type keeps its code, tenant and creation stamp for good'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_crm_milestone_types_guard
  BEFORE UPDATE OR DELETE ON awcms_crm_milestone_types
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_milestone_types_guard();

-- Recording needs a LIVE (not archived) type, and an evidence reference when the
-- type demands one. The route checks both under a lock on the type row; this is
-- the database saying it too, so a second writer cannot skip either rule.
CREATE OR REPLACE FUNCTION awcms_crm_lead_milestones_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
DECLARE
  type_status text;
  type_requires_evidence boolean;
BEGIN
  SELECT status, requires_evidence
    INTO type_status, type_requires_evidence
  FROM awcms_crm_milestone_types
  WHERE tenant_id = NEW.tenant_id AND id = NEW.milestone_type_id;

  IF type_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'a milestone can only be recorded against an active milestone type'
      USING ERRCODE = '23514';
  END IF;

  IF type_requires_evidence AND NEW.evidence_ref IS NULL THEN
    RAISE EXCEPTION 'this milestone type requires an evidence reference'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_crm_lead_milestones_insert_guard
  BEFORE INSERT ON awcms_crm_lead_milestones
  FOR EACH ROW EXECUTE FUNCTION awcms_crm_lead_milestones_insert_guard();

COMMENT ON TABLE awcms_crm_milestone_types IS
  'Issue #1680 / ADR-0153 -- the tenant''s catalogue of business milestone codes: data, never a column or a seed. Archived, never deleted; the code is fixed.';
COMMENT ON TABLE awcms_crm_lead_milestones IS
  'Issue #1680 / ADR-0153 -- a milestone recorded on a lead with a time and an opaque evidence reference. Append-only for every role; inherits the lead''s business scope.';

ALTER TABLE awcms_crm_milestone_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_milestone_types FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_crm_milestone_types_tenant_isolation
  ON awcms_crm_milestone_types
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_crm_milestone_types FROM awcms_app;
REVOKE ALL ON awcms_crm_milestone_types FROM awcms_worker;

ALTER TABLE awcms_crm_lead_milestones ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_crm_lead_milestones FORCE ROW LEVEL SECURITY;

CREATE POLICY awcms_crm_lead_milestones_tenant_isolation
  ON awcms_crm_lead_milestones
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_crm_lead_milestones FROM awcms_app;
REVOKE UPDATE ON awcms_crm_lead_milestones FROM awcms_app;
REVOKE ALL ON awcms_crm_lead_milestones FROM awcms_worker;
