-- Issue #2437 (ADR-0209). A password or a second factor that was changed after a
-- backup goes back to the old one when the backup is restored. The ledger of
-- sql/1180 gains two kinds that say THAT it changed, for which person and when.
-- No secret is stored. `erasures:replay` then makes the person set it up again.
--
--   password_changed  target: the principal. A change or a reset, not the first
--                     sign-in that copies the unchanged hash onto the principal
--   mfa_changed       target: the principal. A factor activated or disabled, or
--                     recovery codes issued
--
-- Unlike an erasure, this happens more than once to one record, so the time is
-- part of the key for these two kinds. The ledger stays append-only.
--
-- `awcms_principals` and the MFA tables are global: they name no tenant. The
-- entry is written under the tenant of the transaction, where the change was
-- made. One entry is enough, because the person has one credential. Without a
-- tenant the change is refused, as an erasure is when its entry cannot be
-- written: an unrecorded change would come back with nothing to say so.
--
-- An account whose identity has no principal keeps its password on the identity,
-- where no trigger sees a change. The writers of today all make the link, so the
-- last part links what is left, as sql/112 did. The id of a new principal is the
-- lowest id of the identities it joins, not a random one: a backup from before
-- this file, restored and then migrated, gets the same id as the database the
-- list was written from.
--
-- One CHECK widened, one unique index split in two, one function, three triggers
-- and the links. No change from before this file is listed: its time was not
-- kept.

ALTER TABLE awcms_executed_erasures
  DROP CONSTRAINT awcms_executed_erasures_kind_check;

ALTER TABLE awcms_executed_erasures
  ADD CONSTRAINT awcms_executed_erasures_kind_check CHECK (
    kind IN ('subject_request', 'crm_lead', 'form_submission',
             'telegram_contact', 'crm_lead_note', 'whatsapp_recipient',
             'access_policy_revoked', 'scope_assignment_revoked',
             'machine_credential_revoked', 'delegated_grant_revoked',
             'password_changed', 'mfa_changed')
  );

DROP INDEX awcms_executed_erasures_target_key;

CREATE UNIQUE INDEX awcms_executed_erasures_target_key
  ON awcms_executed_erasures (tenant_id, kind, target_id)
  WHERE target_id IS NOT NULL
    AND kind NOT IN ('password_changed', 'mfa_changed');

CREATE UNIQUE INDEX awcms_executed_erasures_credential_change_key
  ON awcms_executed_erasures (tenant_id, kind, target_id, executed_at)
  WHERE kind IN ('password_changed', 'mfa_changed');

COMMENT ON TABLE awcms_executed_erasures IS
  'Issue #2404 and #2437. One row per executed erasure, final revocation of access, or change of a password or second factor: tenant, kind, record id, scope, time, the subject of a data subject request, and for a WhatsApp recipient the keyed hashes of the number. Written only by the three recording functions. Read by deploy/backup/export-erasures.sh.';

CREATE OR REPLACE FUNCTION awcms_record_credential_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_tenant uuid := nullif(current_setting('app.current_tenant_id', true), '')::uuid;
  v_principal uuid;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'a password or second factor is changed only in a transaction with app.current_tenant_id set, so that the change is recorded'
      USING ERRCODE = '42501';
  END IF;

  IF TG_ARGV[0] = 'password_changed' THEN
    v_principal := NEW.id;
  ELSE
    v_principal := NEW.principal_id;
  END IF;

  INSERT INTO awcms_executed_erasures (tenant_id, kind, target_id)
  VALUES (v_tenant, TG_ARGV[0], v_principal)
  ON CONFLICT DO NOTHING;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION awcms_record_credential_change() FROM PUBLIC;
ALTER FUNCTION awcms_record_credential_change() OWNER TO awcms_erasure_recorder;

CREATE TRIGGER awcms_principals_record_password_change
  AFTER UPDATE OF password_hash ON awcms_principals
  FOR EACH ROW
  WHEN (NEW.password_hash IS DISTINCT FROM OLD.password_hash
        AND (OLD.password_hash IS NOT NULL
             OR NEW.credential_epoch IS DISTINCT FROM OLD.credential_epoch))
  EXECUTE FUNCTION awcms_record_credential_change('password_changed');

CREATE TRIGGER awcms_principal_mfa_factors_record_change
  AFTER UPDATE OF status ON awcms_principal_mfa_factors
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status
        AND (OLD.status = 'active' OR NEW.status = 'active'))
  EXECUTE FUNCTION awcms_record_credential_change('mfa_changed');

CREATE TRIGGER awcms_principal_mfa_recovery_codes_record_change
  AFTER INSERT ON awcms_principal_mfa_recovery_codes
  FOR EACH ROW
  EXECUTE FUNCTION awcms_record_credential_change('mfa_changed');

-- Link what is left. Cross-tenant, so FORCE is off for these two statements; a
-- failure rolls the whole file back.
ALTER TABLE awcms_identities NO FORCE ROW LEVEL SECURITY;

INSERT INTO awcms_principals (id, email_normalized)
SELECT min(i.id::text)::uuid, lower(btrim(i.login_identifier))
FROM awcms_identities i
WHERE i.principal_id IS NULL AND btrim(i.login_identifier) <> ''
GROUP BY lower(btrim(i.login_identifier))
ON CONFLICT (email_normalized) DO NOTHING;

UPDATE awcms_identities i
SET principal_id = p.id
FROM awcms_principals p
WHERE p.email_normalized = lower(btrim(i.login_identifier))
  AND i.principal_id IS NULL;

ALTER TABLE awcms_identities FORCE ROW LEVEL SECURITY;
