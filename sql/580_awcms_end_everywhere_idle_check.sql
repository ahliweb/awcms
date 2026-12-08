-- Idle check in the end-everywhere definer's caller lookup (#1650).
--
-- `awcms_end_own_sessions_everywhere` (sql/485, #1644) derives the principal
-- from the live session whose token hash it is given, and it ENDS sessions in
-- every tenant of that principal. Its caller lookup checked the credential
-- epoch but not the inactivity bound, because `awcms_sessions.last_seen_at`
-- (sql/484, #1642) was not merged yet. Every other live-session reader refuses
-- an idle row through the shared `sessionCredentialCurrent` fragment; this
-- function's own lookup is the one place that could still resolve a session
-- the application no longer treats as live. The TypeScript path refuses an idle
-- session before calling it, so this is defence in depth — but the function is
-- the part that acts across tenants, so it must not rely on its caller having
-- looked first.
--
-- ## How the bound reaches SQL
--
-- The idle bounds are operator configuration
-- (AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN / _AAL2_MIN, `session-idle-policy.ts`),
-- not constants, and the definer cannot read the process environment. They
-- arrive as two integer PARAMETERS in seconds, and the function VALIDATES them
-- against the very bounds the application enforces:
--
--   aal1: 300 .. 86400  (5 .. 1440 min), default 43200 (12 h)
--   aal2: 300 ..  3600  (5 ..   60 min), default  3600 (1 h)
--
-- A value that is NULL or outside its range is replaced by the DEFAULT — the
-- same fallback the application applies to a bad environment value — never by
-- "no limit" and never by the out-of-range number. So whatever the caller
-- passes, the bound cannot be looser than the ceiling (the aal2 ceiling is the
-- NIST SP 800-63B-4 figure), and it cannot disable the check. The caller can
-- only pick a value inside the range an operator may configure anyway.
-- Parameters rather than transaction-local settings: they are typed, visible at
-- the call site, and there is no "forgot to set it" state to reason about.
--
-- The predicate is the one in `sessionCredentialCurrent`, character for
-- character in meaning: `last_seen_at > now() - bound`, `aal1` gets the aal1
-- bound and EVERY other assurance level the stricter aal2 bound, `now()` being
-- the transaction start on both sides because the stamp is written with the
-- database clock too.
--
-- ## Signature change, so the old overload is dropped
--
-- Adding parameters would leave the (text, text) function from sql/485 in
-- place — an overload with no idle check that `awcms_app` could still call.
-- It is dropped here, and `security:readiness` now also fails if any function
-- of this name other than the reviewed one exists. Owner, search_path and
-- EXECUTE are re-established exactly as sql/485 set them; the owner role gains
-- column SELECT on `assurance_level` and `last_seen_at` (nothing else), which
-- the new predicate reads.

BEGIN;

GRANT SELECT (assurance_level, last_seen_at)
  ON awcms_sessions TO awcms_session_containment;

DROP FUNCTION IF EXISTS awcms_end_own_sessions_everywhere(text, text);

CREATE OR REPLACE FUNCTION awcms_end_own_sessions_everywhere(
  p_token_hash text,
  p_correlation_id text,
  p_idle_aal1_sec integer,
  p_idle_aal2_sec integer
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
  v_idle_aal1 integer;
  v_idle_aal2 integer;
BEGIN
  IF v_origin_text IS NULL OR v_origin_text = '' THEN
    RETURN QUERY SELECT 0, 0;
    RETURN;
  END IF;

  v_origin := v_origin_text::uuid;

  -- Inactivity bounds (seconds): the caller's value only inside the range the
  -- application itself accepts, otherwise the default. Never "no limit".
  v_idle_aal1 := CASE
    WHEN p_idle_aal1_sec BETWEEN 300 AND 86400 THEN p_idle_aal1_sec
    ELSE 43200 END;
  v_idle_aal2 := CASE
    WHEN p_idle_aal2_sec BETWEEN 300 AND 3600 THEN p_idle_aal2_sec
    ELSE 3600 END;

  -- The caller: a live, epoch-current, not-idle session of THIS tenant, by
  -- token hash.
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
    AND COALESCE(s.credential_epoch, 0) >= p.credential_epoch
    AND s.last_seen_at > now() - interval '1 second' * (
      CASE WHEN s.assurance_level = 'aal1'
           THEN v_idle_aal1 ELSE v_idle_aal2 END
    );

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

COMMENT ON FUNCTION awcms_end_own_sessions_everywhere(text, text, integer, integer) IS
  '#1644 / S6 of #1531, idle check #1650. Bound to the caller: derives the principal from the live, epoch-current, not-idle session of the transaction tenant whose token hash is passed (idle bound per assurance_level from the two integer parameters, validated against the application''s own range and defaulting when NULL or out of range); for each of that principal''s identities (one per tenant) stamps revoked_at on live sessions except the calling one and writes one identity_access own_sessions.ended_everywhere audit row in that tenant, under the existing tenant-isolation policies (app.current_tenant_id is switched per tenant and restored). Returns two counts, never a tenant id. Owner awcms_session_containment (NOLOGIN, memberless, column grants only); EXECUTE for awcms_app only.';

REVOKE ALL ON FUNCTION awcms_end_own_sessions_everywhere(text, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_end_own_sessions_everywhere(text, text, integer, integer) TO awcms_app;
ALTER FUNCTION awcms_end_own_sessions_everywhere(text, text, integer, integer)
  OWNER TO awcms_session_containment;

COMMIT;
