-- "End all my sessions" across every tenant (#1644, S6 of #1531).
--
-- Self-service and admin "revoke all" act on ONE tenant: `awcms_sessions` is
-- FORCE RLS and a request transaction is scoped to the tenant it was opened
-- for. The application ends a person's sessions EVERYWHERE by advancing
-- `awcms_principals.credential_epoch` (sql/144) — but the acceptance also asks
-- for the end of each session to be recorded, and audited, IN EACH TENANT the
-- person belongs to. No request transaction can write another tenant's rows.
--
-- `awcms_end_own_sessions_everywhere(token_hash, correlation_id)` is that one
-- step. It is bound to the CALLER, not to a parameter naming somebody: the
-- principal is derived from the live session whose token hash is passed, read
-- in the transaction's own tenant (`app.current_tenant_id`). Nothing about the
-- other tenants is returned — two counts only — so the caller learns no tenant
-- id or name, not even of their own memberships.
--
-- For every identity of that principal (one per tenant) it:
--   * switches `app.current_tenant_id` to that tenant for the duration, so the
--     EXISTING tenant-isolation policies of awcms_sessions, awcms_tenant_users
--     and awcms_audit_events govern every write — no permissive policy is
--     added to them;
--   * stamps `revoked_at` on the identity's live sessions, except the calling
--     session (the caller stays signed in, re-stamped by the application);
--   * writes one `identity_access` / `own_sessions.ended_everywhere` audit row
--     in that tenant (counts only; whether it was initiated there, never where
--     from).
-- and restores the caller's tenant setting before returning.
--
-- ## Owner role
--
-- `awcms_session_containment`: NOLOGIN, memberless, NOBYPASSRLS. Column grants
-- only, exactly what the body touches. Its single permissive policy is the
-- cross-tenant READ of `awcms_identities (id, tenant_id, principal_id)` that
-- finding the person's other identities needs — the sql/261 precedent
-- (`awcms_principal_reach`). EXECUTE is granted to `awcms_app` only. Pinned by
-- `security:readiness` (REVIEWED_NARROW policy, DEFINER_OWNER_ROLES, and the
-- function's attributes, grants and body hash).

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_session_containment'
  ) THEN
    CREATE ROLE awcms_session_containment
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_session_containment;

GRANT SELECT (id, tenant_id, principal_id)
  ON awcms_identities TO awcms_session_containment;
GRANT SELECT (id, tenant_id, identity_id, token_hash, revoked_at, expires_at,
              credential_epoch)
  ON awcms_sessions TO awcms_session_containment;
GRANT SELECT (id, credential_epoch)
  ON awcms_principals TO awcms_session_containment;
GRANT UPDATE (revoked_at)
  ON awcms_sessions TO awcms_session_containment;
GRANT SELECT (id, tenant_id, identity_id)
  ON awcms_tenant_users TO awcms_session_containment;
GRANT INSERT (
  tenant_id, actor_tenant_user_id, module_key, action, resource_type,
  resource_id, severity, message, attributes, correlation_id
) ON awcms_audit_events TO awcms_session_containment;

DROP POLICY IF EXISTS awcms_identities_session_containment_read
  ON awcms_identities;
CREATE POLICY awcms_identities_session_containment_read
  ON awcms_identities
  FOR SELECT
  TO awcms_session_containment
  USING (true);

CREATE OR REPLACE FUNCTION awcms_end_own_sessions_everywhere(
  p_token_hash text,
  p_correlation_id text
)
RETURNS TABLE (tenant_count integer, revoked_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_origin_text text := current_setting('app.current_tenant_id', true);
  v_origin uuid;
  v_keep uuid;
  v_principal uuid;
  v_member record;
  v_actor uuid;
  v_n integer;
  v_tenants integer := 0;
  v_total integer := 0;
BEGIN
  IF v_origin_text IS NULL OR v_origin_text = '' THEN
    RETURN QUERY SELECT 0, 0;
    RETURN;
  END IF;

  v_origin := v_origin_text::uuid;

  -- The caller: a live, epoch-current session of THIS tenant, by token hash.
  SELECT s.id, i.principal_id
    INTO v_keep, v_principal
  FROM awcms_sessions s
  JOIN awcms_identities i
    ON i.id = s.identity_id AND i.tenant_id = s.tenant_id
  JOIN awcms_principals p ON p.id = i.principal_id
  WHERE s.tenant_id = v_origin
    AND s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.expires_at > now()
    AND COALESCE(s.credential_epoch, 0) >= p.credential_epoch;

  IF v_keep IS NULL OR v_principal IS NULL THEN
    RETURN QUERY SELECT 0, 0;
    RETURN;
  END IF;

  FOR v_member IN
    SELECT i.id AS identity_id, i.tenant_id
    FROM awcms_identities i
    WHERE i.principal_id = v_principal
    ORDER BY i.tenant_id
  LOOP
    PERFORM set_config('app.current_tenant_id', v_member.tenant_id::text, true);

    WITH revoked AS (
      UPDATE awcms_sessions
      SET revoked_at = now()
      WHERE tenant_id = v_member.tenant_id
        AND identity_id = v_member.identity_id
        AND id <> v_keep
        AND revoked_at IS NULL
        AND expires_at > now()
      RETURNING id
    )
    SELECT count(*)::integer INTO v_n FROM revoked;

    v_actor := NULL;
    SELECT tu.id INTO v_actor
    FROM awcms_tenant_users tu
    WHERE tu.tenant_id = v_member.tenant_id
      AND tu.identity_id = v_member.identity_id;

    INSERT INTO awcms_audit_events (
      tenant_id, actor_tenant_user_id, module_key, action, resource_type,
      resource_id, severity, message, attributes, correlation_id
    ) VALUES (
      v_member.tenant_id, v_actor, 'identity_access',
      'own_sessions.ended_everywhere', 'identity',
      v_member.identity_id::text, 'warning',
      'The person ended all of their sessions in every tenant; '
        || v_n::text || ' live session(s) ended here.',
      jsonb_build_object(
        'revokedCount', v_n,
        'initiatedHere', v_member.tenant_id = v_origin
      ),
      p_correlation_id
    );

    v_tenants := v_tenants + 1;
    v_total := v_total + v_n;
  END LOOP;

  PERFORM set_config('app.current_tenant_id', v_origin_text, true);

  RETURN QUERY SELECT v_tenants, v_total;
END;
$function$;

COMMENT ON FUNCTION awcms_end_own_sessions_everywhere(text, text) IS
  '#1644 / S6 of #1531. Bound to the caller: derives the principal from the live session of the transaction tenant whose token hash is passed; for each of that principal''s identities (one per tenant) stamps revoked_at on live sessions except the calling one and writes one identity_access own_sessions.ended_everywhere audit row in that tenant, under the existing tenant-isolation policies (app.current_tenant_id is switched per tenant and restored). Returns two counts, never a tenant id. Owner awcms_session_containment (NOLOGIN, memberless, column grants only); EXECUTE for awcms_app only.';

REVOKE ALL ON FUNCTION awcms_end_own_sessions_everywhere(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_end_own_sessions_everywhere(text, text) TO awcms_app;
ALTER FUNCTION awcms_end_own_sessions_everywhere(text, text)
  OWNER TO awcms_session_containment;

COMMIT;
