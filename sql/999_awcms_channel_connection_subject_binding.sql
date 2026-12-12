-- channel_accounts -- bind a `grant`-shaped connection to the provider-side
-- subject its token actually belongs to (Issue #2010; security audit M1 of
-- PR #1952, a prerequisite of the Instagram Q10 production gate).
--
-- ## Why a definer and not a wider grant
--
-- `external_subject_id` (sql/478) is deliberately NOT in the UPDATE grant of
-- `awcms_social_token` (sql/479 grants it `grant_state`, the token pointers and
-- the lifecycle columns, and nothing else), and two BEFORE UPDATE guards
-- (sql/479, sql/482) raise 23514 when that role tries to change it. sql/478
-- states the reason: the unclaimed-connection sweep rests on the column, and
-- "a retention floor never depends on a column the bounded role can write"
-- (slice S1 audit lesson 5).
--
-- Facebook escapes this because it INSERTS one connection per Page, and the
-- role's INSERT grant does include the column. Instagram's exchange returns
-- `outcome: 'grant'` against a connection that ALREADY EXISTS (written pending
-- by `startOAuthGrant`), so naming its subject needs an UPDATE -- the one the
-- guards refuse. Widening the role's grant is the wrong fix: it would hand the
-- bounded role the column the retention floor stands on. This is the pattern
-- `sql/426` established for the dispatcher instead, and the module README
-- already anticipates ("the owner may later admit a reviewed definer").
--
-- ## Why this does not weaken the retention floor
--
-- The floor is evaded by a row LEAVING the sweep's predicate
-- (`external_subject_id IS NOT NULL`), never by entering it. This function only
-- ever writes NULL -> value: it refuses to change a subject that is already
-- set (23514) and can never clear one. So the role gains the power to put a
-- connection UNDER the 24-hour sweep, which is what Issue #2010 wants, and not
-- the power to lift one out of it.
--
-- ## Why the provider is checked here, and why the list is ONE provider
--
-- Inside a definer the caller's RESTRICTIVE policies do not apply: the owner
-- role is not `awcms_social_token`, so the sql/482 policies that bound that
-- role to the six social providers are silent. Without a bound of its own, the
-- token role could name a subject on a connection of ANY provider of its
-- tenant -- a WhatsApp or ESP connection.
--
-- The bound here is NARROWER than sql/482's six, on review of PR #2060. A
-- bound subject is only meaningful where the subject IS the account, because
-- `account-directory.ts` refuses a registration whose external id differs from
-- it. For `facebook`, `linkedin`, `youtube` and `tiktok` the token holder is
-- not the account (sql/318: one connection can expose several accounts), so a
-- subject bound there would refuse every legitimate registration instead of
-- only the squat. Those providers reach their accounts through
-- `outcome: 'subjects'`, which never calls this function at all.
--
-- So the list is `instagram`: the only grant-shaped exchanger that exists, and
-- one whose subject is the professional account itself. A provider joins the
-- list when its exchanger lands AND its subject is checked to be the account.
-- A connection of any other provider gets `NOT_APPLICABLE`, which is NOT a
-- refusal: the caller carries on with the activation.
--
-- Binding is restricted to a `pending` grant: the subject is named during the
-- activation that the exchange job is in the middle of, never afterwards.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_channel_subject_binder'
  ) THEN
    CREATE ROLE awcms_channel_subject_binder
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_channel_subject_binder
  NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;

GRANT USAGE ON SCHEMA public TO awcms_channel_subject_binder;

-- Exactly the columns the body reads and writes. `FOR UPDATE` needs an UPDATE
-- privilege on the row, which the column UPDATE grant provides. The owner is
-- NOBYPASSRLS, so the permissive tenant-isolation policy of sql/318 still
-- applies inside the function.
GRANT SELECT (tenant_id, id, provider, grant_state, external_subject_id)
  ON awcms_channel_provider_connections TO awcms_channel_subject_binder;
GRANT UPDATE (external_subject_id)
  ON awcms_channel_provider_connections TO awcms_channel_subject_binder;

CREATE OR REPLACE FUNCTION awcms_channel_connection_bind_subject(
  p_tenant_id uuid,
  p_connection_id uuid,
  p_external_subject_id text
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_existing text;
  v_provider text;
BEGIN
  IF p_tenant_id IS NULL OR p_connection_id IS NULL
     OR p_tenant_id IS DISTINCT FROM
        NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'awcms_channel_connection_bind_subject: the tenant is not the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- The same shape the column CHECK of sql/478 admits, refused here so the
  -- caller gets this function's own error instead of a constraint violation.
  IF p_external_subject_id IS NULL
     OR p_external_subject_id !~ '^[A-Za-z0-9_.:-]{1,128}$' THEN
    RAISE EXCEPTION 'awcms_channel_connection_bind_subject: the subject id is not one the column admits'
      USING ERRCODE = '22023';
  END IF;

  -- Bound to the providers whose SUBJECT IS THE ACCOUNT, which is the only
  -- case where binding means anything: `account-directory.ts` compares the
  -- bound subject with the external id being registered. For `facebook`,
  -- `linkedin`, `youtube` and `tiktok` the token holder is NOT the account
  -- (sql/318: one connection can expose several accounts), so a subject bound
  -- there would refuse every legitimate registration. Instagram's grant names
  -- the professional account itself, and it is the only grant-shaped exchanger
  -- that exists; the others reach accounts through `outcome: 'subjects'`, which
  -- never calls this function. A provider joins this list when its exchanger
  -- lands AND its subject is checked to be the account — not before.
  SELECT c.provider, c.external_subject_id
    INTO v_provider, v_existing
  FROM awcms_channel_provider_connections AS c
  WHERE c.tenant_id = p_tenant_id
    AND c.id = p_connection_id
    AND c.grant_state = 'pending'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_BINDABLE';
  END IF;

  -- Distinct from NOT_BINDABLE on purpose: the connection is fine, this
  -- provider simply has no subject to bind, so the caller carries on with the
  -- activation instead of refusing it.
  IF v_provider <> 'instagram' THEN
    RETURN 'NOT_APPLICABLE';
  END IF;

  IF v_existing IS NOT NULL THEN
    IF v_existing = p_external_subject_id THEN
      RETURN 'ALREADY_BOUND';
    END IF;

    RAISE EXCEPTION 'awcms_channel_connection_bind_subject: a connection subject is set once and never changed'
      USING ERRCODE = '23514';
  END IF;

  UPDATE awcms_channel_provider_connections
  SET external_subject_id = p_external_subject_id
  WHERE tenant_id = p_tenant_id
    AND id = p_connection_id;

  RETURN 'BOUND';
END;
$function$;

COMMENT ON FUNCTION awcms_channel_connection_bind_subject(uuid, uuid, text) IS
  'Issue #2010 (security audit M1 of PR #1952). Names the provider-side subject a pending social connection of the transaction tenant holds a token for, so an account can only be registered against the connection that owns it. Writes NULL -> value once and never changes or clears a subject, which is why the unclaimed-connection sweep of sql/478 still does not rest on a column awcms_social_token can write. Returns BOUND, ALREADY_BOUND (same value), NOT_APPLICABLE (a pending connection of a provider whose subject is not its account, so nothing to bind and the caller carries on) or NOT_BINDABLE (no pending connection of this tenant with this id). Raises 42501 when the tenant argument is not app.current_tenant_id, 22023 for a subject id the column would refuse, 23514 on an attempt to change a subject already set. Bounded to instagram, narrower than the sql/482 policies: a bound subject only means anything where the subject is the account. Owner awcms_channel_subject_binder (column privileges only); EXECUTE for awcms_social_token only.';

REVOKE ALL ON FUNCTION awcms_channel_connection_bind_subject(uuid, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_channel_connection_bind_subject(uuid, uuid, text)
  TO awcms_social_token;
ALTER FUNCTION awcms_channel_connection_bind_subject(uuid, uuid, text)
  OWNER TO awcms_channel_subject_binder;
