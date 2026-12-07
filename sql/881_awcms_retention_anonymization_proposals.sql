-- identity_access / data_lifecycle -- the 90-day anonymisation sweep PROPOSES, a
-- human CHECKER decides (Issue #1834, sub-issue of epic #1397; owner decision of
-- 6 December 2026, class "Identitas & akun": anonymise an account 90 days after
-- it is deactivated, via ADR-0094). Forward-only; `sql/125` and `sql/880` are
-- applied and are NOT edited.
--
-- ## The decision this migration encodes, and the one it does NOT take
--
-- ADR-0094 Decision 3 makes an erasure maker/checker: it is irreversible, so
-- one person asks and a DIFFERENT person decides, and the database refuses a
-- decision by the person who asked (`awcms_subject_requests_checker_is_not_maker`).
-- A scheduled sweep that anonymised on its own would be a second path around
-- that checker. Nothing in the owner's decision of 6 December says the checker
-- is waived for a clock-driven erasure, so this migration does not waive it: the
-- sweep only OPENS a request, in the same `awcms_subject_requests` ledger and in
-- the same `pending_approval` state a person's request starts in, and the
-- existing `POST /api/v1/data-lifecycle/subject-requests/{id}/decide` is still
-- the only thing that runs an erasure. Whether to waive the checker for this
-- class is the owner's call and is recorded as an open decision, not taken here.
--
-- ## What changes in the ledger
--
--   * `requested_by` becomes NULLable, but only for a request with
--     `origin = 'retention_sweep'` (a CHECK ties the two together): the sweep has
--     no person to name, and inventing one (a service account posing as a
--     tenant user) would put a fiction in the one table whose purpose is to say
--     who asked. A NULL maker makes the rule "checker is not maker" (which compares
--     decided_by with requested_by) vacuous for a sweep request: approval of a
--     proposal needs exactly ONE human, and that is the intent (ADR-0184). What
--     replaces it is the CHECK `awcms_subject_requests_sweep_decision_check`:
--     a sweep request is pending until a decision NAMES a checker, and the
--     checker is never the person the request is about.
--   * `origin` says which kind of request a row is: `manual` (the existing
--     person-initiated kind, the default) or `retention_sweep`.
--   * `scope` says how much an approval executes: `full` (the whole ADR-0094
--     plan, the existing behaviour) or `account_class` (only the tables of the
--     "Identitas & akun" class: the identity_access and profile_identity
--     descriptors). A sweep request is ALWAYS `account_class`, enforced by the
--     same CHECK: approving a retention proposal must never erase the person's
--     comments, drafts or media, whose own retention classes decide those.
--   * at most ONE pending sweep request per account (a partial unique index), so
--     the sweep is idempotent by the database, not by a read that could race.
--
-- ## Who may open a request, and what it can open
--
-- The sweep runs as `awcms_worker`, which can read four columns of
-- `awcms_tenant_users` (sql/302: id, tenant_id, identity_id, status; NOT the
-- deactivation clock), has no UPDATE on it, holds only SELECT and DELETE on
-- `awcms_subject_requests` (sql/129, for the retention purge of the ledger; no
-- INSERT), and must not (a worker that could UPDATE the
-- membership could also re-activate anyone). The privilege goes to two narrow
-- SECURITY DEFINER functions instead (precedent: `sql/142`, `sql/048`), owned by a
-- dedicated NOLOGIN role with no members:
--
--   awcms_retention_anonymization_eligible(tenant, tenant_user, unhandled_only,
--     limit)  -- READ ONLY. The one definition of "this account is due".
--   awcms_propose_retention_anonymizations(tenant, limit)
--     -- INSERTs pending requests for exactly those accounts, nothing else.
--
-- Both take a tenant id and REFUSE any tenant other than the transaction's own
-- (`app.current_tenant_id`, set by `withTenant`), and the existing
-- `*_tenant_isolation` policies still apply to the owner role (it holds no
-- BYPASSRLS and no policy of its own), so a caller cannot widen the read by
-- passing another tenant's id. Every value the proposer writes is a literal in
-- this file or a row it read: no caller-supplied text reaches the ledger. What
-- a compromised worker can do with it is open pending requests for accounts that
-- really are due, which only adds work to a checker's inbox.
--
-- ## "Due" is defined once, here
--
-- An account is due when ALL of these hold, on the database clock:
--
--   1. its membership is `inactive` and `deactivated_at` (sql/880) is at least
--      90 days old: an ACTIVE account is never due, a reactivated one is not
--      (the clock was cleared), 89 days is not, 91 is;
--   2. it is NOT the last administrator: if it still holds an active grant of a
--      system role (`is_system`, directly or through a group), at least one
--      OTHER ACTIVE member must hold one, the same rule `setTenantUserStatus`
--      applies to deactivation. Anonymising the only owner would leave a tenant
--      with an administrator nobody can ever be again;
--   3. there is NO active legal hold that reaches the class: a hold with no
--      descriptor key (a tenant-wide, litigation-style hold) or on an
--      `identity_access.*` / `profile_identity.*` descriptor. Holds are scoped
--      by descriptor, not by person, so this is conservative by construction:
--      any such hold pauses the whole class for the tenant until a human
--      releases it;
--   4. no erasure of this person was COMPLETED (a person erased once is not
--      erased again), and, for the sweep (`unhandled_only`), none is pending
--      and the sweep has not already opened one in this deactivation episode: a
--      request the checker REJECTED is not re-opened every night (a person who
--      is reactivated and deactivated again starts a new episode, and a new
--      90 days).
--
-- The active-role-grants join below mirrors `activeRoleGrants()` of
-- `src/modules/identity-access/application/grant-source.ts`; a parity test runs
-- both over the same fixtures so the two cannot drift silently (ADR-0079).
--
-- ## Not in this migration
--
-- No new permission: approving is `data_lifecycle.subject_erasure.approve`, as
-- before. No DELETE and no UPDATE for any role on any table. No anonymisation:
-- the executor is `runSubjectErasure`, unchanged.

-- 1. The ledger.
ALTER TABLE awcms_subject_requests
  ALTER COLUMN requested_by DROP NOT NULL;

ALTER TABLE awcms_subject_requests
  ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'full';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'awcms_subject_requests'::regclass
      AND conname = 'awcms_subject_requests_origin_check'
  ) THEN
    ALTER TABLE awcms_subject_requests
      ADD CONSTRAINT awcms_subject_requests_origin_check
      CHECK (origin IN ('manual', 'retention_sweep')),
      ADD CONSTRAINT awcms_subject_requests_scope_check
      CHECK (scope IN ('full', 'account_class')),
      -- A person-initiated request names its maker; a sweep request names none
      -- and is always an erasure of the account class. The two shapes are the
      -- whole table: nothing else is allowed.
      ADD CONSTRAINT awcms_subject_requests_origin_shape_check
      CHECK (
        (origin = 'manual' AND requested_by IS NOT NULL)
        OR (
          origin = 'retention_sweep'
          AND requested_by IS NULL
          AND request_type = 'erasure'
          AND scope = 'account_class'
        )
      ),
      -- A sweep request is only ever OPENED pending, and it leaves that state
      -- only through a decision that names a HUMAN checker: it cannot be
      -- completed or rejected by an UPDATE that names nobody. A sweep request
      -- has no maker, so "checker is not maker" cannot guard it; what stands in
      -- its place is "somebody decided it" and "not the person it is about".
      -- (A deactivated account cannot sign in, so the second is defence in
      -- depth: it also stops a request being decided by a row written for it.)
      ADD CONSTRAINT awcms_subject_requests_sweep_decision_check
      CHECK (
        origin <> 'retention_sweep'
        OR (
          (status = 'pending_approval' OR decided_by IS NOT NULL)
          AND decided_by IS DISTINCT FROM subject_tenant_user_id
        )
      );
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS awcms_subject_requests_retention_pending_key
  ON awcms_subject_requests (tenant_id, subject_tenant_user_id)
  WHERE origin = 'retention_sweep' AND status = 'pending_approval';

COMMENT ON COLUMN awcms_subject_requests.origin IS
  'Who opened the request: manual (a person, requested_by names them) or retention_sweep (the 90-day anonymisation sweep of epic #1397, requested_by is NULL). A sweep request is only ever opened pending_approval by awcms_propose_retention_anonymizations (sql/881) and is decided by a human checker through the ordinary decide endpoint.';
COMMENT ON COLUMN awcms_subject_requests.scope IS
  'How much an approval executes: full (the whole ADR-0094 plan) or account_class (only the identity_access and profile_identity descriptors, the "Identitas & akun" class). Always account_class for a sweep request.';

-- 2. The owner role of the two functions. NOLOGIN, no members, no bypass.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_retention_proposer'
  ) THEN
    CREATE ROLE awcms_retention_proposer
      NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO awcms_retention_proposer;

-- READ: exactly the columns the due-predicate looks at. No credential, no name,
-- no identifier column of any table.
GRANT SELECT (id, tenant_id, status, deactivated_at)
  ON awcms_tenant_users TO awcms_retention_proposer;
GRANT SELECT (tenant_id, subject_type, tenant_user_id, user_group_id, role_id,
              status, effective_from, effective_to)
  ON awcms_access_policies TO awcms_retention_proposer;
GRANT SELECT (id, tenant_id, deleted_at)
  ON awcms_user_groups TO awcms_retention_proposer;
GRANT SELECT (tenant_id, user_group_id, tenant_user_id)
  ON awcms_user_group_members TO awcms_retention_proposer;
GRANT SELECT (id, tenant_id, is_system, deleted_at)
  ON awcms_roles TO awcms_retention_proposer;
GRANT SELECT (tenant_id, descriptor_key, status)
  ON awcms_data_lifecycle_legal_holds TO awcms_retention_proposer;
GRANT SELECT (id, tenant_id, subject_tenant_user_id, request_type, status,
              origin, requested_at)
  ON awcms_subject_requests TO awcms_retention_proposer;

-- WRITE: one table, INSERT only, and only the columns the proposer sets. Every
-- other column takes its default (id, requested_at, created_at, updated_at); the
-- maker, the decision and the outcome columns are not writable by this role.
GRANT INSERT (tenant_id, subject_tenant_user_id, request_type, status, reason,
              origin, scope)
  ON awcms_subject_requests TO awcms_retention_proposer;

-- 3. "Due", defined once.
CREATE OR REPLACE FUNCTION awcms_retention_anonymization_eligible(
  p_tenant_id uuid,
  p_tenant_user_id uuid,
  p_unhandled_only boolean,
  p_limit integer
)
RETURNS TABLE (tenant_user_id uuid, deactivated_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
BEGIN
  -- Only the transaction's own tenant. The tenant-isolation policies already
  -- confine every read below to it; this makes a wrong argument an error
  -- instead of an empty answer that reads as "nothing is due".
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'retention candidates are read only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 THEN
    p_limit := 1;
  ELSIF p_limit > 1000 THEN
    p_limit := 1000;
  END IF;

  RETURN QUERY
  WITH grants AS (
    SELECT ap.tenant_user_id AS holder, ap.role_id
    FROM awcms_access_policies ap
    WHERE ap.tenant_id = p_tenant_id
      AND ap.subject_type = 'tenant_user'
      AND ap.status = 'active'
      AND ap.effective_from <= now()
      AND (ap.effective_to IS NULL OR ap.effective_to > now())
    UNION ALL
    SELECT m.tenant_user_id AS holder, ap.role_id
    FROM awcms_access_policies ap
    JOIN awcms_user_groups gr
      ON gr.id = ap.user_group_id AND gr.tenant_id = ap.tenant_id
     AND gr.deleted_at IS NULL
    JOIN awcms_user_group_members m
      ON m.user_group_id = gr.id AND m.tenant_id = gr.tenant_id
    WHERE ap.tenant_id = p_tenant_id
      AND ap.subject_type = 'user_group'
      AND ap.status = 'active'
      AND ap.effective_from <= now()
      AND (ap.effective_to IS NULL OR ap.effective_to > now())
  ),
  administrators AS (
    SELECT DISTINCT g.holder
    FROM grants g
    JOIN awcms_roles r ON r.id = g.role_id AND r.tenant_id = p_tenant_id
    WHERE r.is_system = true AND r.deleted_at IS NULL
  )
  SELECT tu.id, tu.deactivated_at
  FROM awcms_tenant_users tu
  WHERE tu.tenant_id = p_tenant_id
    AND tu.status = 'inactive'
    AND tu.deactivated_at <= now() - interval '90 days'
    AND (p_tenant_user_id IS NULL OR tu.id = p_tenant_user_id)
    -- Not the last administrator (setTenantUserStatus applies the same rule).
    AND NOT (
      EXISTS (SELECT 1 FROM administrators a WHERE a.holder = tu.id)
      AND NOT EXISTS (
        SELECT 1
        FROM administrators a
        JOIN awcms_tenant_users other
          ON other.id = a.holder AND other.tenant_id = p_tenant_id
        WHERE a.holder <> tu.id AND other.status = 'active'
      )
    )
    -- No active legal hold that reaches the class (holds are per descriptor, not
    -- per person, so the whole class waits).
    AND NOT EXISTS (
      SELECT 1
      FROM awcms_data_lifecycle_legal_holds h
      WHERE h.tenant_id = p_tenant_id
        AND h.status = 'active'
        AND (
          h.descriptor_key IS NULL
          OR h.descriptor_key LIKE 'identity\_access.%'
          OR h.descriptor_key LIKE 'profile\_identity.%'
        )
    )
    -- A person erased once is not erased again.
    AND NOT EXISTS (
      SELECT 1
      FROM awcms_subject_requests sr
      WHERE sr.tenant_id = p_tenant_id
        AND sr.subject_tenant_user_id = tu.id
        AND sr.request_type = 'erasure'
        AND sr.status = 'completed'
    )
    AND (
      NOT p_unhandled_only
      OR NOT EXISTS (
        SELECT 1
        FROM awcms_subject_requests sr
        WHERE sr.tenant_id = p_tenant_id
          AND sr.subject_tenant_user_id = tu.id
          AND sr.request_type = 'erasure'
          AND (
            sr.status = 'pending_approval'
            OR (sr.origin = 'retention_sweep'
                AND sr.requested_at >= tu.deactivated_at)
          )
      )
    )
  ORDER BY tu.deactivated_at, tu.id
  LIMIT p_limit;
END;
$function$;

COMMENT ON FUNCTION awcms_retention_anonymization_eligible(uuid, uuid, boolean, integer) IS
  'Issue #1834. The one definition of "this account is due for the 90-day anonymisation": inactive for at least 90 days on the database clock (sql/880), not the last administrator, no legal hold reaching the identity/profile class, not already erased, and (unhandled_only) no pending or already-opened request in this deactivation episode. READ ONLY, refuses any tenant but the transaction tenant, ordered oldest first and bounded (clamped to 1000). SECURITY DEFINER owned by awcms_retention_proposer; EXECUTE for awcms_worker (the proposer job and its dry run) and awcms_app (the checker''s re-check at approval time).';

-- 4. The proposer: opens pending requests for the due accounts, nothing else.
CREATE OR REPLACE FUNCTION awcms_propose_retention_anonymizations(
  p_tenant_id uuid,
  p_limit integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_opened integer;
BEGIN
  -- The eligible function re-checks the tenant against the transaction's, so a
  -- caller cannot propose for another tenant by passing its id.
  WITH due AS (
    SELECT e.tenant_user_id, e.deactivated_at
    FROM awcms_retention_anonymization_eligible(
           p_tenant_id, NULL, true, p_limit
         ) e
  ),
  opened AS (
    INSERT INTO awcms_subject_requests
      (tenant_id, subject_tenant_user_id, request_type, status, reason,
       origin, scope)
    SELECT p_tenant_id,
           d.tenant_user_id,
           'erasure',
           'pending_approval',
           'Retention policy (owner decision of 2026-12-06, epic #1397): the account has been inactive since '
             || to_char(d.deactivated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
             || ', more than 90 days. Anonymisation of the identity and profile records is proposed; a checker decides.',
           'retention_sweep',
           'account_class'
    FROM due d
    ON CONFLICT DO NOTHING
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_opened FROM opened;

  RETURN v_opened;
END;
$function$;

COMMENT ON FUNCTION awcms_propose_retention_anonymizations(uuid, integer) IS
  'Issue #1834. Opens one pending_approval erasure request (origin retention_sweep, scope account_class, no maker) per account that awcms_retention_anonymization_eligible reports as due, oldest first, at most p_limit. Idempotent (a partial unique index allows one pending sweep request per account). Executes NOTHING: the ADR-0094 maker/checker approval is the only thing that anonymises. Takes a tenant id and a batch size and nothing else, so no caller-supplied value is ever written; EXECUTE restricted to awcms_worker.';

REVOKE ALL ON FUNCTION awcms_retention_anonymization_eligible(uuid, uuid, boolean, integer)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_propose_retention_anonymizations(uuid, integer)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION awcms_retention_anonymization_eligible(uuid, uuid, boolean, integer)
  TO awcms_worker, awcms_app;
GRANT EXECUTE ON FUNCTION awcms_propose_retention_anonymizations(uuid, integer)
  TO awcms_worker;

-- The proposer calls the eligibility function as its definer.
GRANT EXECUTE ON FUNCTION awcms_retention_anonymization_eligible(uuid, uuid, boolean, integer)
  TO awcms_retention_proposer;

-- Reassign so SECURITY DEFINER really runs as that role. Requires SUPERUSER at
-- migration time, an invariant this repo already demands.
ALTER FUNCTION awcms_retention_anonymization_eligible(uuid, uuid, boolean, integer)
  OWNER TO awcms_retention_proposer;
ALTER FUNCTION awcms_propose_retention_anonymizations(uuid, integer)
  OWNER TO awcms_retention_proposer;
