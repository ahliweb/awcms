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
--   linked_by       the signed-in person who verified and linked (composite
--                   tenant foreign key to the tenant user).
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
-- A link is never edited: the guard refuses any UPDATE of a crm_leads row (to
-- change a link, remove it and record a new one).

ALTER TABLE awcms_profile_entity_links ADD COLUMN IF NOT EXISTS method text;
ALTER TABLE awcms_profile_entity_links ADD COLUMN IF NOT EXISTS provenance_ref text;
ALTER TABLE awcms_profile_entity_links ADD COLUMN IF NOT EXISTS linked_by uuid;

ALTER TABLE awcms_profile_entity_links
  ADD CONSTRAINT awcms_profile_entity_links_linked_by_fk
  FOREIGN KEY (tenant_id, linked_by)
  REFERENCES awcms_tenant_users (tenant_id, id);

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

CREATE INDEX IF NOT EXISTS awcms_profile_entity_links_linked_by_idx
  ON awcms_profile_entity_links (tenant_id, linked_by)
  WHERE linked_by IS NOT NULL;

CREATE OR REPLACE FUNCTION awcms_profile_entity_links_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.module_key = 'crm_leads' THEN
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
