-- profile_identity -- the first writer of `awcms_profile_entity_links`: a lead's
-- optional link to a canonical profile (Issue #1678, ADR-0153 section 5 and N2,
-- owner decision O6 of 6 December 2026). Forward-only; `sql/003`, `sql/701` and
-- `sql/940` are applied and are NOT edited.
--
-- ## What this adds
--
-- The table had no writer. A link created for a CRM lead must carry the facts
-- ADR-0153 section 5 names: the METHOD, the PROVENANCE, WHO linked and WHEN
-- (`created_at` already records when). Three nullable columns are added so the
-- existing rows (none are written by code today) stay valid:
--
--   method          the method of the `contact_link_evidence` row that justified
--                   the link (a closed value of ADR-0148 section 6, copied, never
--                   a new method);
--   provenance_ref  the id of that evidence row, as an OPAQUE reference. It is
--                   deliberately not a foreign key: a profile_identity table
--                   never references a crm table;
--   linked_by       the signed-in person who verified and linked (a tenant user
--                   id kept as an actor stamp, with NO foreign key, like the
--                   stamps of the other profile tables: a `profile_identity`
--                   table never references an `identity_access` one).
--
-- A CHECK makes them mandatory for `module_key = 'crm_leads'`, so no lead link
-- can exist without its evidence, whoever writes the row.
--
-- ## Retention: a link is a profile referrer, and it is removed, not revoked
--
-- `sql/940` (and `retained-profile-referrers.ts`) treats ANY row of this table
-- as "the profile is in use" (`live: 'any'`), and the table's own descriptor
-- says an association is "removed outright when it must end" (erasure
-- `hard_delete`). So a lead link keeps a soft-deleted profile from being
-- anonymised for as long as it exists, which is the intended meaning, and
-- ENDING a link deletes the row (the revocation facts live in the audit log and
-- in the evidence row it points to). A revoked-but-kept row would hold the
-- profile forever. This migration does not change `sql/940`.
--
-- ## Immutability
--
-- A link is never edited: the guard refuses any UPDATE that touches a crm_leads
-- row, before or after (to change a link, remove it and record a new one).
--
-- ## The evidence is a precondition of the link
--
-- A lead link rests on a live `contact_link_evidence` row. When that row is
-- revoked or erased the link ends with it. The application removes the link
-- first, with an audit row per link (`removeProfileLinksCitingEvidence`); this
-- trigger is the backstop for the paths that do not run application code (the
-- SQL retention sweep of `sql/981` erases evidence as `awcms_crm_lead_retainer`,
-- which holds no privilege on this table), so a lead anonymised by the sweep can
-- never leave a live link behind. SECURITY DEFINER, owned by the dedicated
-- NOLOGIN role `awcms_profile_link_evidence_cleanup` (created below). Like any
-- tenant table it needs the session tenant (`app.current_tenant_id`) because the
-- tenant isolation policy applies to its owner; every real path sets it.

ALTER TABLE awcms_profile_entity_links ADD COLUMN IF NOT EXISTS method text;
ALTER TABLE awcms_profile_entity_links ADD COLUMN IF NOT EXISTS provenance_ref text;
ALTER TABLE awcms_profile_entity_links ADD COLUMN IF NOT EXISTS linked_by uuid;

ALTER TABLE awcms_profile_entity_links
  ADD CONSTRAINT awcms_profile_entity_links_provenance_check
  CHECK (
    (method IS NULL AND provenance_ref IS NULL AND linked_by IS NULL
      AND module_key <> 'crm_leads')
    OR (
      method IN ('first_party_form', 'reply_to_addressed_message')
      AND provenance_ref ~ '^[A-Za-z0-9._:-]{1,128}$'
      AND linked_by IS NOT NULL
    )
  );

CREATE OR REPLACE FUNCTION awcms_profile_entity_links_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.module_key = 'crm_leads' OR NEW.module_key = 'crm_leads' THEN
    RAISE EXCEPTION 'a lead link is never edited; remove it and record a new one'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE TRIGGER awcms_profile_entity_links_guard
  BEFORE UPDATE ON awcms_profile_entity_links
  FOR EACH ROW EXECUTE FUNCTION awcms_profile_entity_links_guard();

COMMENT ON COLUMN awcms_profile_entity_links.provenance_ref IS
  'Opaque id of the evidence that justified the link (for crm_leads: awcms_contact_link_evidence.id). Not a foreign key by design.';

-- The owner. A dedicated NOLOGIN, memberless, non-inheriting role (the `sql/750`
-- and `sql/881` pattern), so the definer function below does NOT run as the
-- migration role. It can read exactly four columns of the link table and delete
-- from it, and two RESTRICTIVE policies (the `sql/940` floor pattern) narrow what
-- the tenant isolation policy allows it to the rows of a lead link. The function
-- body keeps its own `tenant_id = NEW.tenant_id` predicate and, because the
-- tenant isolation policy reads the session tenant and applies to this owner too,
-- sets that tenant to the evidence row's own tenant for the length of the delete
-- and puts the previous value back (a session that set none, such as a
-- maintenance superuser, would otherwise fail on the unset setting).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_profile_link_evidence_cleanup'
  ) THEN
    CREATE ROLE awcms_profile_link_evidence_cleanup
      NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_profile_link_evidence_cleanup;
GRANT SELECT (tenant_id, module_key, entity_type, provenance_ref)
  ON awcms_profile_entity_links TO awcms_profile_link_evidence_cleanup;
GRANT DELETE ON awcms_profile_entity_links TO awcms_profile_link_evidence_cleanup;

DROP POLICY IF EXISTS awcms_profile_entity_links_evidence_cleanup_select
  ON awcms_profile_entity_links;
CREATE POLICY awcms_profile_entity_links_evidence_cleanup_select
  ON awcms_profile_entity_links AS RESTRICTIVE FOR SELECT
  TO awcms_profile_link_evidence_cleanup
  USING (module_key = 'crm_leads' AND entity_type = 'lead');

DROP POLICY IF EXISTS awcms_profile_entity_links_evidence_cleanup_delete
  ON awcms_profile_entity_links;
CREATE POLICY awcms_profile_entity_links_evidence_cleanup_delete
  ON awcms_profile_entity_links AS RESTRICTIVE FOR DELETE
  TO awcms_profile_link_evidence_cleanup
  USING (module_key = 'crm_leads' AND entity_type = 'lead');

CREATE OR REPLACE FUNCTION awcms_contact_link_evidence_end_profile_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_previous text := current_setting('app.current_tenant_id', true);
BEGIN
  PERFORM set_config('app.current_tenant_id', NEW.tenant_id::text, true);

  DELETE FROM awcms_profile_entity_links
  WHERE tenant_id = NEW.tenant_id
    AND module_key = 'crm_leads'
    AND entity_type = 'lead'
    AND provenance_ref = NEW.id::text;

  PERFORM set_config('app.current_tenant_id', COALESCE(v_previous, ''), true);

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_contact_link_evidence_end_profile_link() FROM PUBLIC;

-- Reassign so SECURITY DEFINER really runs as that role (a superuser at
-- migration time, an invariant this repository already demands).
ALTER FUNCTION awcms_contact_link_evidence_end_profile_link()
  OWNER TO awcms_profile_link_evidence_cleanup;

CREATE TRIGGER awcms_contact_link_evidence_end_profile_link
  AFTER UPDATE OF revoked_at, erased_at ON awcms_contact_link_evidence
  FOR EACH ROW
  WHEN (NEW.revoked_at IS NOT NULL OR NEW.erased_at IS NOT NULL)
  EXECUTE FUNCTION awcms_contact_link_evidence_end_profile_link();
