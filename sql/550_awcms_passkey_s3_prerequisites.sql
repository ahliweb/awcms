-- Issue #1608 (the S3 prerequisites carried from the S2b schema review of PR
-- #1592, ADR-0168 section 7 and amendments A7/A9), part 1 of 2: the three
-- passkey-table controls. Part 2 (`sql/551`) gives every principal its WebAuthn
-- user handle (A11).
--
-- Nothing here produces a passkey: no endpoint, no flag, no caller. Each item is
-- a control the S2b schema documented as "enforced by the S3 code" and that the
-- database can enforce instead, so that S3 is written against an invariant
-- rather than a promise.
--
-- ## 1. The challenge purge floor, in the database
--
-- The data-lifecycle purge of `awcms_passkey_challenges` is the generic engine,
-- and its one-day floor lived only in the module's registry descriptor. A
-- worker that connects as `awcms_worker` is bound by RLS but not by that
-- descriptor: with a tenant context set it could DELETE a LIVE challenge (the
-- single-use record an in-flight ceremony is waiting for) or a freshly consumed
-- one (the replay record of A9's insert-on-consume variant). The floor therefore
-- moves into the table: the worker may delete only a challenge that expired more
-- than one day ago, a day being ninety-six times the 15-minute TTL ceiling.
--
-- It is a RESTRICTIVE policy, not a permissive one. `awcms_passkey_challenges_
-- tenant_isolation` is permissive and unscoped (it applies to every role), and
-- permissive policies OR together: a permissive worker-only policy would leave
-- the tenant policy admitting every row of the tenant and narrow nothing. A
-- RESTRICTIVE policy is AND-ed with it, so the worker's DELETE needs the tenant
-- AND the floor. It is scoped `TO awcms_worker` and `FOR DELETE`, so it changes
-- nothing for any other role or verb (`awcms_app` holds no DELETE at all).
--
-- The floor rests on `expires_at`, which the guard trigger of `sql/472` lets no
-- role change after INSERT, and which the worker can read (it is one of its
-- three granted columns) so the policy expression is evaluable under its own
-- column privileges. The cutoff uses `now()` (the start of the purge's
-- transaction), which only ever errs toward keeping a row.
--
-- ## 2. At most ten active credentials per principal
--
-- ADR-0168 section 7: "at most 10 active credentials per principal". A
-- constraint cannot say it (it spans rows) and a count-then-insert in the
-- application is a race: N registrations in flight each see nine and each
-- insert. The limit is therefore a BEFORE INSERT trigger that first takes a
-- row lock on the PRINCIPAL and only then counts, so concurrent registrations
-- of one principal queue behind each other and the (n+1)-th always counts the
-- n rows its predecessors committed (READ COMMITTED takes a fresh snapshot for
-- the counting statement after the lock is granted).
--
--   * The lock is `FOR NO KEY UPDATE`: it conflicts with itself (so it
--     serialises registrations) and with another `UPDATE` of the principal row,
--     but NOT with the `FOR KEY SHARE` that every foreign key into
--     `awcms_principals` takes, so an unrelated insert of an identity or a
--     credential-less table is never queued behind a registration. A concurrent
--     login-lockout UPDATE of the same principal waits for the registration's
--     transaction, which is short (one INSERT).
--   * The lock is taken only for a row that will count (`revoked_at IS NULL`):
--     a revoked row cannot be revived (the guard freezes it), so an insert that
--     arrives already revoked can never raise the active total.
--   * The trigger is named after `awcms_principal_passkeys_guard`
--     alphabetically, and BEFORE triggers fire in name order, so the ceremony
--     check runs first and a refused registration never takes the lock.
--   * `10` is the database CEILING. S3's configuration (ADR-0168 section 7,
--     "configurable") may choose a lower number; a higher one is a migration
--     and an ADR amendment, the same way the 15-minute challenge TTL ceiling is.
--   * `SECURITY INVOKER`: `awcms_app` is the only role that can INSERT here and
--     it already holds SELECT on the table and UPDATE on the principal row.
--
-- ## 3. A revoked or clone-suspected passkey cannot step up a NEW row
--
-- `awcms_session_passkey_owner_guard` proved ownership. Revocation and a clone
-- suspicion are not ownership, so the guard did not look at them, and S3 was to
-- remember to check `revoked_at` itself (section 7 of the ADR: a gate reads
-- `revoked_at`). That stays true for a gate; this adds the defence in depth for
-- the writers: no session and no handoff code can be INSERTED, or re-pointed,
-- naming a credential that is revoked or quarantined. The guard still fires only
-- when the passkey id or identity of a row changes (the WHEN clauses of
-- `sql/472` are untouched), so revoking a passkey never makes the session it
-- stepped up un-revocable and never blocks an unrelated UPDATE of that session.
--
-- One consequence is deliberate and recorded rather than hidden: a handoff
-- consume mints a new session from the code's snapshot of the step-up
-- (`session-handoff-directory.ts`). If the passkey was revoked between issue and
-- consume, the INSERT is refused with `23514` and S3/S4 must answer it as
-- "step up again" (fail closed), not as a server fault.
--
-- No DML, no table rewrite: one policy, two functions, one trigger.

BEGIN;

-- 1. The worker's purge floor.
DROP POLICY IF EXISTS awcms_passkey_challenges_worker_purge_floor
  ON awcms_passkey_challenges;

CREATE POLICY awcms_passkey_challenges_worker_purge_floor
  ON awcms_passkey_challenges
  AS RESTRICTIVE
  FOR DELETE
  TO awcms_worker
  USING (expires_at < now() - interval '1 day');

-- 2. The per-principal credential ceiling.
CREATE OR REPLACE FUNCTION awcms_principal_passkeys_limit_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_active integer;
BEGIN
  IF NEW.revoked_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM awcms_principals WHERE id = NEW.principal_id FOR NO KEY UPDATE;
  SELECT count(*) INTO v_active
  FROM awcms_principal_passkeys p
  WHERE p.principal_id = NEW.principal_id AND p.revoked_at IS NULL;
  IF v_active >= 10 THEN
    RAISE EXCEPTION 'a principal holds at most 10 active passkeys' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS awcms_principal_passkeys_limit ON awcms_principal_passkeys;
CREATE TRIGGER awcms_principal_passkeys_limit
  BEFORE INSERT ON awcms_principal_passkeys
  FOR EACH ROW EXECUTE FUNCTION awcms_principal_passkeys_limit_guard();

-- 3. The owner guard, now also refusing a revoked or quarantined credential.
-- Ownership stays the first test, with its original message.
CREATE OR REPLACE FUNCTION awcms_session_passkey_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM awcms_principal_passkeys p
    JOIN awcms_identities i ON i.principal_id = p.principal_id
    WHERE p.id = NEW.stepped_up_passkey_id
      AND i.id = NEW.identity_id
  ) THEN
    RAISE EXCEPTION 'a session can only be stepped up by a passkey of its own principal' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM awcms_principal_passkeys p
    WHERE p.id = NEW.stepped_up_passkey_id
      AND (p.revoked_at IS NOT NULL OR p.clone_suspected_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'a revoked or clone-suspected passkey cannot step up a session' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION awcms_principal_passkeys_limit_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_session_passkey_owner_guard() FROM PUBLIC;

COMMENT ON POLICY awcms_passkey_challenges_worker_purge_floor
  ON awcms_passkey_challenges IS
  'Issue #1608 (sql/550). RESTRICTIVE, worker-only, DELETE-only: awcms_worker may delete a passkey challenge only once it expired more than one day ago, so the retention floor of ADR-0168 A9 holds in the database and not merely in the purge descriptor. AND-ed with the tenant isolation policy.';

COMMENT ON FUNCTION awcms_principal_passkeys_limit_guard() IS
  'Issue #1608 (sql/550), ADR-0168 section 7. Refuses the eleventh active (non-revoked) passkey of a principal. Takes FOR NO KEY UPDATE on the principal row before counting, so concurrent registrations of one principal serialise and cannot each see nine. 10 is the database ceiling; S3 configuration may choose lower.';

COMMIT;
