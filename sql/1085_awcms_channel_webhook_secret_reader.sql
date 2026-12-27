-- 1085: the web role reads a webhook signing secret through one function
-- (Issue #2352, ADR-0148 section 5, least privilege). First of two releases:
-- this one ADDS the narrow read; a later migration narrows the table SELECT of
-- `awcms_app` once no running version needs it.
--
-- The web process checks the signature of an inbound webhook, so it needs one
-- of the eight kinds of value in `awcms_channel_secrets`. The other seven are
-- opened by jobs that log in as their own role.
--
--   * `awcms_channel_webhook_secret_ciphertext` answers the ciphertext of ONE
--     `webhook_signing_secret` row of the transaction tenant. Another kind, an
--     unknown id, a deleted row and another tenant's row are all NULL, so the
--     answer never says which kind of value an id names. It returns ciphertext:
--     the key ring stays outside the database.
--   * Its owner is a NOLOGIN role without members that may read four columns of
--     this one table, and a RESTRICTIVE policy shows it webhook secrets only.
--     The body, the policy and the row level security of the table each hold
--     the line when another one is changed.
--
-- `security:readiness` pins the function, the policy, the role and its columns.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_channel_webhook_secret_reader'
  ) THEN
    CREATE ROLE awcms_channel_webhook_secret_reader
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

-- Holds on a cluster where the role already exists.
ALTER ROLE awcms_channel_webhook_secret_reader
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

GRANT USAGE ON SCHEMA public TO awcms_channel_webhook_secret_reader;

GRANT SELECT (id, tenant_id, purpose, ciphertext)
  ON awcms_channel_secrets TO awcms_channel_webhook_secret_reader;

DROP POLICY IF EXISTS awcms_channel_secrets_webhook_secret_reader_purpose
  ON awcms_channel_secrets;

CREATE POLICY awcms_channel_secrets_webhook_secret_reader_purpose
  ON awcms_channel_secrets
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_channel_webhook_secret_reader
  USING (purpose = 'webhook_signing_secret');

CREATE OR REPLACE FUNCTION awcms_channel_webhook_secret_ciphertext(
  p_tenant_id uuid,
  p_secret_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS NULL
     OR p_tenant_id IS DISTINCT FROM
        NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'awcms_channel_webhook_secret_ciphertext: the tenant is not the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  RETURN (
    SELECT s.ciphertext
    FROM awcms_channel_secrets AS s
    WHERE s.tenant_id = p_tenant_id
      AND s.id = p_secret_id
      AND s.purpose = 'webhook_signing_secret'
  );
END;
$function$;

REVOKE ALL ON FUNCTION awcms_channel_webhook_secret_ciphertext(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_channel_webhook_secret_ciphertext(uuid, uuid)
  TO awcms_app;
ALTER FUNCTION awcms_channel_webhook_secret_ciphertext(uuid, uuid)
  OWNER TO awcms_channel_webhook_secret_reader;

COMMENT ON FUNCTION awcms_channel_webhook_secret_ciphertext(uuid, uuid) IS
  'Issue #2352 (sql/1085). The ciphertext of one webhook_signing_secret of the transaction tenant, for the signature check of an inbound webhook. NULL for another purpose, an unknown or deleted id and another tenant''s row alike; 42501 when the tenant argument is not app.current_tenant_id. Owner awcms_channel_webhook_secret_reader (four columns, one policy); EXECUTE for awcms_app only.';

COMMENT ON ROLE awcms_channel_webhook_secret_reader IS
  'Issue #2352 (sql/1085). Owner of awcms_channel_webhook_secret_ciphertext and nothing else: SELECT of id, tenant_id, purpose and ciphertext of awcms_channel_secrets, bounded to webhook_signing_secret rows. NOLOGIN, no member.';
