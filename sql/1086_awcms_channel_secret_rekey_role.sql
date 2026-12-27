-- 1086: `channel-accounts:secrets:rekey` runs as its own role (Issue #2352,
-- ADR-0148 section 5, ADR-0182 section 9: a job that decrypts credentials logs
-- in as itself). Until now it ran on the web login, which is the one other
-- reason `awcms_app` needs to read every channel ciphertext.
--
-- Shape of sql/954 (the crm_leads rekey role):
--
--   * NOLOGIN and without a password. An operator activates LOGIN when a key is
--     rotated and gives the job its own connection string; no other process
--     reads it.
--   * It lists the tenants by id, reads six columns of `awcms_channel_secrets`
--     and writes the five columns a rotation changes. No INSERT, no DELETE, no
--     other table except its own audit rows.
--   * A guard trigger bounds WHAT it may write: the row moves to another key,
--     the key id column matches the envelope, and the version goes up by one. A
--     policy cannot say this, because a policy sees the new row only. The guard
--     of sql/320 keeps the tenant, the purpose and the id for every role.
--   * One audit row per tenant run, bounded to five counters by a RESTRICTIVE
--     policy. The database bounds the shape of that row, not its truth.
--
-- `security:readiness` pins the grants, the policy, both guards, the role
-- attributes and the session bounds.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_channel_secret_rekey'
  ) THEN
    CREATE ROLE awcms_channel_secret_rekey
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

-- Holds on a cluster where the role already exists. Without NOLOGIN: an operator
-- may have activated the login for a rotation.
ALTER ROLE awcms_channel_secret_rekey
  NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

GRANT USAGE ON SCHEMA public TO awcms_channel_secret_rekey;

GRANT SELECT (id) ON awcms_tenants TO awcms_channel_secret_rekey;

GRANT SELECT (id, tenant_id, purpose, ciphertext, key_id, version)
  ON awcms_channel_secrets TO awcms_channel_secret_rekey;
GRANT UPDATE (ciphertext, key_id, version, rotated_at, updated_at)
  ON awcms_channel_secrets TO awcms_channel_secret_rekey;

-- The columns the shared audit writer names.
GRANT INSERT (
  tenant_id, actor_tenant_user_id, actor_tenant_id, delegated_grant_id,
  module_key, action, resource_type, resource_id, severity, message,
  attributes, correlation_id
) ON awcms_audit_events TO awcms_channel_secret_rekey;

-- SECURITY INVOKER on purpose: `current_user` is the role that writes.
CREATE OR REPLACE FUNCTION awcms_channel_secrets_rekey_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF current_user <> 'awcms_channel_secret_rekey' THEN
    RETURN NEW;
  END IF;

  IF NEW.key_id IS NOT DISTINCT FROM OLD.key_id
     OR NEW.key_id IS DISTINCT FROM split_part(NEW.ciphertext, ':', 2)
     OR NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'the rekey role only moves a channel secret to another key'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_channel_secrets_rekey_guard
  ON awcms_channel_secrets;

CREATE TRIGGER awcms_channel_secrets_rekey_guard
  BEFORE UPDATE ON awcms_channel_secrets
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_secrets_rekey_guard();

COMMENT ON FUNCTION awcms_channel_secrets_rekey_guard() IS
  'Issue #2352 (sql/1086). Binds awcms_channel_secret_rekey alone: an UPDATE must change key_id, key_id must be the one inside the envelope, and version must go up by one. Every other role passes; the guard of sql/320 binds them all.';

-- Role comment, session bounds (sql/428 convention).
COMMENT ON ROLE awcms_channel_secret_rekey IS
  'Issue #2352 (sql/1086). The login of `bun run channel-accounts:secrets:rekey` ONLY: re-encrypts the channel secrets of every tenant onto the active key and writes its own bounded audit rows. NOLOGIN until an operator activates it for a rotation; no other privilege.';

ALTER ROLE awcms_channel_secret_rekey SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE awcms_channel_secret_rekey SET transaction_timeout = '30s';

-- Last on purpose: a policy change takes an exclusive lock on the audit table,
-- which every request writes, and holds it until this migration commits.
DROP POLICY IF EXISTS awcms_audit_events_channel_secret_rekey_insert
  ON awcms_audit_events;

CREATE POLICY awcms_audit_events_channel_secret_rekey_insert
  ON awcms_audit_events
  AS RESTRICTIVE
  FOR INSERT
  TO awcms_channel_secret_rekey
  WITH CHECK (
    module_key = 'channel_accounts'
    AND action = 'secrets_rekey'
    AND resource_type = 'channel_secrets'
    AND resource_id IS NULL
    AND severity = 'info'
    AND message = 'Channel secret rekey of a tenant run.'
    AND actor_tenant_user_id IS NULL
    AND actor_tenant_id IS NULL
    AND delegated_grant_id IS NULL
    AND (correlation_id IS NULL
         OR correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
    AND jsonb_typeof(attributes) = 'object'
    AND (attributes - ARRAY[
      'total', 'rekeyed', 'alreadyActive', 'undecryptable', 'remaining'
    ]) = '{}'::jsonb
    AND attributes ?& ARRAY[
      'total', 'rekeyed', 'alreadyActive', 'undecryptable', 'remaining'
    ]
    AND jsonb_typeof(attributes -> 'total') = 'number'
    AND jsonb_typeof(attributes -> 'rekeyed') = 'number'
    AND jsonb_typeof(attributes -> 'alreadyActive') = 'number'
    AND jsonb_typeof(attributes -> 'undecryptable') = 'number'
    AND jsonb_typeof(attributes -> 'remaining') = 'number'
    AND (attributes ->> 'total') ~ '^(0|[1-9][0-9]{0,8})$'
    AND (attributes ->> 'rekeyed') ~ '^(0|[1-9][0-9]{0,8})$'
    AND (attributes ->> 'alreadyActive') ~ '^(0|[1-9][0-9]{0,8})$'
    AND (attributes ->> 'undecryptable') ~ '^(0|[1-9][0-9]{0,8})$'
    AND (attributes ->> 'remaining') ~ '^(0|[1-9][0-9]{0,8})$'
  );
