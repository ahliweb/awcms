-- crm_leads -- the contact-point rekey job (Issue #1683, ADR-0153 section 5,
-- ADR-0137 section 3, ADR-0182 section 9). Forward-only; sql/342 and sql/344 are
-- applied and are NOT edited: the guard function is replaced here.
--
-- ## What the job does
--
-- `bun run crm-leads:contacts:rekey` moves every live contact point of every
-- tenant onto the ACTIVE (first) key of the two rings of the module: the
-- ciphertext `value_encrypted` onto the first key of CRM_LEADS_ENCRYPTION_KEYS
-- and the keyed hash `value_hash` onto the first key of CRM_LEADS_HASH_KEYS. The
-- two columns change together in one UPDATE; `value_masked`, the kind, the
-- platform and the lead never change. It is run by an operator (a rotation
-- action, like telegram:chat:rekey and channel-accounts:secrets:rekey), never on
-- a timer.
--
-- ## Why a role of its own, and not `awcms_app` or `awcms_worker`
--
-- The job reads every contact value in clear (it must decrypt to re-hash) and
-- holds both rings. The programme rule for such a job is ADR-0182 section 9: a
-- dedicated login role, column-scoped, floored by RESTRICTIVE policies, with a
-- trigger that limits VALUES and not only columns, and no shared login in the
-- job's environment.
--
--   * `awcms_app` cannot be the writer: the guard trigger of sql/344 refuses
--     every role an edit of a live contact value, and loosening it for the app
--     role would let a compromised request path rewrite a contact point.
--   * `awcms_worker` cannot be it either: it is the shared login of ~40 jobs,
--     and a column grant on the contact values would hand every one of them the
--     power to rewrite one (the issue's "grant the worker" is satisfied by the
--     same column-scoped grant to a role that ONLY this job logs in as).
--
-- ## The role
--
-- `awcms_crm_lead_rekey`: NOLOGIN, passwordless, no members, no bypass, shipped
-- inactive like every dedicated-role job of this repo (a deployment that runs
-- the job activates LOGIN with a secret). It holds:
--
--   * SELECT (id) of `awcms_tenants`: the tenants it walks;
--   * SELECT of nine columns of `awcms_crm_lead_contact_points` (the two value
--     columns, and id, tenant_id, lead_id, kind, platform, revoked_at and
--     erased_at, which the hash domain, the duplicate check and the filters
--     need), and UPDATE of exactly `value_encrypted` and `value_hash`.
--
-- It holds NO privilege on any other table (no lead, no audit table, no
-- settings, no event, no outbox), no INSERT or DELETE anywhere, and EXECUTE on
-- nothing it was not granted.
--
-- ## The floors
--
-- RESTRICTIVE policies narrow what tenant isolation allows: the role sees and
-- changes only a LIVE contact point (`erased_at IS NULL`), and an UPDATE must
-- leave it live with all three values present. They bind only this role.
--
-- ## The guard trigger
--
-- A grant says which COLUMNS, not which VALUES. `awcms_crm_lead_contact_points_guard`
-- keeps its old rule for every other role ("a contact point value is never
-- edited; revoke it and add another") and allows ONE exception, by
-- `current_user`: the rekey role may change `value_encrypted` and `value_hash`
-- of a live row, and only when `value_masked` is unchanged, both values stay
-- present and each has the shape its column requires (a `v2:<keyId>:...`
-- field-encryption envelope; the `keyId:hex` form of the hash is already a
-- CHECK of the table). The trigger cannot know that the new ciphertext decrypts
-- to the old value: a job that holds the rings can write a different contact
-- value, exactly as the web process that wrote it in the first place can. What
-- the database bounds is the column set, the row class and the shape; the job
-- re-derives and verifies in code, and `security:readiness` pins the grants,
-- the floors and the guard body.
--
-- ## Session bounds
--
-- The dedicated-role convention (sql/428): a session that logs in as the role
-- carries `idle_in_transaction_session_timeout` and `transaction_timeout`.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_crm_lead_rekey'
  ) THEN
    CREATE ROLE awcms_crm_lead_rekey
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_crm_lead_rekey;

GRANT SELECT (id) ON awcms_tenants TO awcms_crm_lead_rekey;

GRANT SELECT (id, tenant_id, lead_id, kind, platform, value_encrypted,
              value_hash, revoked_at, erased_at)
  ON awcms_crm_lead_contact_points TO awcms_crm_lead_rekey;
GRANT UPDATE (value_encrypted, value_hash)
  ON awcms_crm_lead_contact_points TO awcms_crm_lead_rekey;

-- Floors (RESTRICTIVE: they only ever narrow tenant isolation, for this role).
DROP POLICY IF EXISTS awcms_crm_lead_contact_points_rekey_floor_select
  ON awcms_crm_lead_contact_points;
CREATE POLICY awcms_crm_lead_contact_points_rekey_floor_select
  ON awcms_crm_lead_contact_points AS RESTRICTIVE FOR SELECT
  TO awcms_crm_lead_rekey
  USING (erased_at IS NULL);

DROP POLICY IF EXISTS awcms_crm_lead_contact_points_rekey_floor_update
  ON awcms_crm_lead_contact_points;
CREATE POLICY awcms_crm_lead_contact_points_rekey_floor_update
  ON awcms_crm_lead_contact_points AS RESTRICTIVE FOR UPDATE
  TO awcms_crm_lead_rekey
  USING (erased_at IS NULL)
  WITH CHECK (
    erased_at IS NULL
    AND value_encrypted IS NOT NULL
    AND value_hash IS NOT NULL
    AND value_masked IS NOT NULL
  );

-- The guard: the old rule for every role, plus the one value-bounded exception.
CREATE OR REPLACE FUNCTION awcms_crm_lead_contact_points_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a contact point is revoked or erased, never removed'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.platform IS DISTINCT FROM OLD.platform
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'a contact point''s lead, kind and platform are immutable'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.erased_at IS NOT NULL AND (
       NEW.erased_at IS DISTINCT FROM OLD.erased_at
       OR NEW.value_encrypted IS NOT NULL) THEN
    RAISE EXCEPTION 'an erased contact point stays erased'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.erased_at IS NULL AND NEW.erased_at IS NULL AND (
       NEW.value_encrypted IS DISTINCT FROM OLD.value_encrypted
       OR NEW.value_hash IS DISTINCT FROM OLD.value_hash
       OR NEW.value_masked IS DISTINCT FROM OLD.value_masked) THEN
    -- The rekey job (Issue #1683): both values move to the active keys, in
    -- place. Nothing else about the row, and no other role, may do this.
    IF current_user = 'awcms_crm_lead_rekey'
       AND NEW.value_masked IS NOT DISTINCT FROM OLD.value_masked
       AND NEW.value_encrypted IS NOT NULL
       AND NEW.value_hash IS NOT NULL
       AND NEW.value_encrypted ~ '^v2:[a-z0-9]{1,8}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$' THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'a contact point value is never edited; revoke it and add another'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION awcms_crm_lead_contact_points_guard() IS
  'Issue #1683 (sql/954; replaces sql/344). A contact point is never removed; its tenant, id, lead, kind, platform and creation instant never change; an erased point stays erased; a live point''s value is never edited by anyone, EXCEPT that the role awcms_crm_lead_rekey may replace value_encrypted and value_hash together (value_masked unchanged, both present, the ciphertext a v2 envelope) to move them onto the active keys of the two rings.';

COMMENT ON ROLE awcms_crm_lead_rekey IS
  'Issue #1683 (sql/954). The login of `bun run crm-leads:contacts:rekey` ONLY: reads the live contact points of every tenant column by column and rewrites value_encrypted and value_hash onto the active keys. NOLOGIN until a deployment activates it; no other privilege.';

-- Session bounds of the dedicated role (sql/428 convention).
ALTER ROLE awcms_crm_lead_rekey SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE awcms_crm_lead_rekey SET transaction_timeout = '30s';
