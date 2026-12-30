-- Issue #2437 (ADR-0208). Access that was taken away comes back when a backup is
-- restored. The ledger of sql/1180 gains four kinds for the revocations that are
-- final, and `erasures:replay` repeats them. Each is written by the database, by
-- the same recording function as an erasure, in the revoking transaction.
--
--   access_policy_revoked       a role grant of a person or a group
--   scope_assignment_revoked    a business-scope assignment
--   machine_credential_revoked  a machine credential
--   delegated_grant_revoked     a delegated access grant
--
-- No row of the four tables returns from revoked to live: a new grant is a new
-- row. So repeating one can only take access away. An expiry is not recorded:
-- the end date is in the restored row and ends it by itself. That includes a
-- delegated grant the sweep of sql/142 ends, which it writes as revoked with
-- reason 'expired' and no actor.
--
-- Additive: one CHECK widened and four AFTER UPDATE triggers. No existing row is
-- changed. The backfill is sql/1331, apart, so that this file holds the locks of
-- the four tables only for the triggers.

ALTER TABLE awcms_executed_erasures
  DROP CONSTRAINT awcms_executed_erasures_kind_check;

ALTER TABLE awcms_executed_erasures
  ADD CONSTRAINT awcms_executed_erasures_kind_check CHECK (
    kind IN ('subject_request', 'crm_lead', 'form_submission',
             'telegram_contact', 'crm_lead_note', 'whatsapp_recipient',
             'access_policy_revoked', 'scope_assignment_revoked',
             'machine_credential_revoked', 'delegated_grant_revoked')
  );

COMMENT ON TABLE awcms_executed_erasures IS
  'Issue #2404 and #2437. One row per executed erasure or final revocation of access: tenant, kind, record id, scope, time, the subject of a data subject request, and for a WhatsApp recipient the keyed hashes of the number. Written only by the two recording functions. Read by deploy/backup/export-erasures.sh.';

CREATE TRIGGER awcms_access_policies_record_revocation
  AFTER UPDATE OF status ON awcms_access_policies
  FOR EACH ROW
  WHEN (NEW.status = 'revoked' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION awcms_record_executed_erasure('access_policy_revoked');

CREATE TRIGGER awcms_business_scope_assignments_record_revocation
  AFTER UPDATE OF status ON awcms_business_scope_assignments
  FOR EACH ROW
  WHEN (NEW.status = 'revoked' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION awcms_record_executed_erasure('scope_assignment_revoked');

CREATE TRIGGER awcms_machine_credentials_record_revocation
  AFTER UPDATE OF revoked_at ON awcms_machine_credentials
  FOR EACH ROW
  WHEN (NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL)
  EXECUTE FUNCTION awcms_record_executed_erasure('machine_credential_revoked');

CREATE TRIGGER awcms_delegated_access_grants_record_revocation
  AFTER UPDATE OF revoked_at ON awcms_delegated_access_grants
  FOR EACH ROW
  WHEN (NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL
        AND (NEW.revoke_reason IS DISTINCT FROM 'expired'
             OR NEW.revoked_by_tenant_user_id IS NOT NULL))
  EXECUTE FUNCTION awcms_record_executed_erasure('delegated_grant_revoked');
