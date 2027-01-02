-- `hr_payroll`: a retired payout account that never paid anybody is deleted after
-- 180 days (Issue #959, owner decision of 2026-12-31). The other half of that
-- decision, keeping an account as long as the payroll records that used it, has
-- no purge: no payroll record is purged yet (ADR-0201, Issue #1447).
--
-- ## Who may be deleted
--
-- A row is deleted only when ALL of these hold. One function says so, and both
-- the purge and the DELETE trigger ask it, so no other statement can delete an
-- account that the purge would keep.
--
--   * It is retired, and was retired at least 180 days ago. `retired_at` is the
--     database's own stamp (sql/1391).
--   * It never paid anybody, as far as the system can know:
--       - a proposal that nobody approved never did: nothing is paid to it;
--       - an account that was in force might have, for every run with a line of
--         the employment that was approved before the account was retired,
--         unless that run was recorded paid or cancelled before the account
--         came into force. No record names the account it used (Issue #961), so
--         any such run keeps the row. This keeps more than was used, never less.
--         It also keeps every run of which sql/1470 reads the account.
--   * No active legal hold on the tenant or on an `hr_payroll` descriptor.
--   * No processing restriction, asked or applied, on the person the employment
--     names (ADR-0203).
--
-- A run approved later than `retired_at` cannot pay a retired account.
--
-- ## Who may run it
--
-- `awcms_worker` holds nothing on the table. It may only execute the purge
-- below, which takes a tenant, a batch size and a dry-run flag, and answers with
-- a count (PAYROLL_WORKER_EXECUTE_ALLOWLIST). The purge is SECURITY DEFINER and
-- owned by `awcms_payroll_retention`, a role that cannot log in, has no members,
-- inherits nothing and does not bypass row-level security. It holds the columns
-- the purge and the predicate read, DELETE on the payout accounts, EXECUTE on
-- the predicate, and nothing else (PAYROLL_DEFINER_OWNER_GRANTS, ADR-0175,
-- amendment of 2027-01-02; `security:readiness` pins it). The web role gets no
-- DELETE. The purge does not depend on the module being switched on in a tenant:
-- an erasure that is owed does not wait for a feature flag.
--
-- BEGIN/END are PL/pgSQL block delimiters, not transaction control.

CREATE OR REPLACE FUNCTION awcms_hr_payroll_payout_account_purgeable(
  p_tenant uuid, p_account uuid
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  RETURN EXISTS (
    SELECT 1
      FROM awcms_hr_payout_accounts a
      JOIN awcms_hr_employments e
        ON e.tenant_id = a.tenant_id AND e.id = a.employment_id
     WHERE a.tenant_id = p_tenant AND a.id = p_account
       AND a.status = 'retired'
       AND a.retired_at <= now() - interval '180 days'
       AND (
         a.approved_at IS NULL
         OR NOT EXISTS (
           SELECT 1
             FROM awcms_hr_payroll_run_lines l
             JOIN awcms_hr_payroll_runs r
               ON r.tenant_id = l.tenant_id AND r.id = l.run_id
            WHERE l.tenant_id = a.tenant_id
              AND l.employment_id = a.employment_id
              AND l.removed_at IS NULL
              AND r.approved_at < a.retired_at
              AND (r.paid_at IS NULL OR r.paid_at >= a.approved_at)
              AND (r.cancelled_at IS NULL OR r.cancelled_at >= a.approved_at)
         )
       )
       AND NOT EXISTS (
         SELECT 1 FROM awcms_data_lifecycle_legal_holds h
          WHERE h.tenant_id = a.tenant_id
            AND h.status = 'active'
            AND (h.descriptor_key IS NULL
                 OR h.descriptor_key LIKE 'hr\_payroll.%')
       )
       AND NOT EXISTS (
         SELECT 1 FROM awcms_processing_restrictions pr
          WHERE pr.tenant_id = a.tenant_id
            AND pr.profile_id = e.profile_id
            AND pr.status IN ('requested', 'applied')
       )
  );
END;
$awcms_hr_payroll$;

-- The guard of sql/1391, with one change: a DELETE is allowed for a row the
-- function above names, and for no other.
CREATE OR REPLACE FUNCTION awcms_hr_payout_accounts_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid;
  v_deleted timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF awcms_hr_payroll_payout_account_purgeable(OLD.tenant_id, OLD.id) THEN
      RETURN OLD;
    END IF;

    RAISE EXCEPTION
      'awcms_hr_payout_accounts: only a retired account that never paid anybody is deleted, 180 days after it was retired (Issue #959)'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed' THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts: an account is born proposed (Issue #959)'
        USING ERRCODE = '55000';
    END IF;

    IF NEW.proposed_by IS NOT NULL OR NEW.approved_by IS NOT NULL
       OR NEW.approved_at IS NOT NULL OR NEW.retired_by IS NOT NULL
       OR NEW.retired_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts: a stamp is written by the database only (Issue #959)'
        USING ERRCODE = '55000';
    END IF;
  ELSIF NEW.status = OLD.status THEN
    -- A key rotation. It changes how the account is stored, not which account it
    -- is, so it is allowed in every state and for every row.
    IF (to_jsonb(NEW) - ARRAY['account_ciphertext', 'account_hash', 'hash_key_id'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['account_ciphertext', 'account_hash', 'hash_key_id']) THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts row %: the facts of an account are immutable (Issue #959)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF (NEW.account_ciphertext = OLD.account_ciphertext
        AND NEW.account_hash = OLD.account_hash)
       OR (NEW.account_ciphertext <> OLD.account_ciphertext
           AND split_part(NEW.account_ciphertext, ':', 2)
             = split_part(OLD.account_ciphertext, ':', 2))
       OR (NEW.account_hash <> OLD.account_hash
           AND split_part(NEW.account_hash, ':', 1)
             = split_part(OLD.account_hash, ':', 1)) THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts row %: a stored account is replaced only under another key (Issue #959)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    PERFORM awcms_hr_payroll_actor(NEW.tenant_id);

    RETURN NEW;
  ELSE
    IF (to_jsonb(NEW) - ARRAY['status', 'approved_at', 'approved_by', 'retired_at',
                              'retired_by', 'retired_reason_code'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status', 'approved_at', 'approved_by', 'retired_at',
                              'retired_by', 'retired_reason_code']) THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts row %: the facts of an account are immutable (Issue #959)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF NOT ((OLD.status = 'proposed' AND NEW.status IN ('approved', 'retired'))
            OR (OLD.status = 'approved' AND NEW.status = 'retired')) THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts row %: % -> % is not a permitted transition (Issue #959)',
        OLD.id, OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;

    IF NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.retired_by IS NOT NULL OR NEW.retired_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payout_accounts: a stamp is written by the database only (Issue #959)'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  v_actor := awcms_hr_payroll_actor(NEW.tenant_id);

  -- FOR NO KEY UPDATE: a concurrent deletion or re-link of the employment queues
  -- behind this transaction, and so does a second writer of its accounts.
  SELECT deleted_at INTO v_deleted
    FROM awcms_hr_employments
   WHERE tenant_id = NEW.tenant_id AND id = NEW.employment_id
   FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'awcms_hr_payout_accounts: the employment was not found (Issue #959)'
      USING ERRCODE = '23503';
  END IF;

  IF awcms_hr_payroll_is_payee(NEW.tenant_id, v_actor, NEW.employment_id) THEN
    RAISE EXCEPTION
      'awcms_hr_payout_accounts: nobody adds, approves or retires their own account (Issue #959)'
      USING ERRCODE = '55000';
  END IF;

  -- Retiring sends no money anywhere, so it stays possible for a deleted employment.
  IF NEW.status = 'retired' THEN
    NEW.retired_by := v_actor;
    NEW.retired_at := clock_timestamp();
    RETURN NEW;
  END IF;

  -- An ended employment still gets its last pay, so only a deleted one is refused.
  IF v_deleted IS NOT NULL THEN
    RAISE EXCEPTION
      'awcms_hr_payout_accounts: the employment is deleted (Issue #959)'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.proposed_by := v_actor;
    NEW.proposed_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, OLD.proposed_by) THEN
    RAISE EXCEPTION
      'awcms_hr_payout_accounts row %: the person who added it cannot approve it (Issue #959)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  -- The insert checked this, but the employment may have been linked since.
  IF awcms_hr_payroll_is_payee(NEW.tenant_id, OLD.proposed_by, NEW.employment_id) THEN
    RAISE EXCEPTION
      'awcms_hr_payout_accounts row %: the person who added it is paid by it (Issue #959)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  NEW.approved_by := v_actor;
  NEW.approved_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

-- The purge, and with `p_dry_run` only its count. At most `p_limit` rows (1 to
-- 1000), the ones retired longest ago first. It takes the tenant's shared
-- retention lock itself, so no legal hold or restriction is recorded meanwhile.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_purge_retired_payout_accounts(
  p_tenant_id uuid, p_limit integer, p_dry_run boolean
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_context text := nullif(current_setting('app.current_tenant_id', true), '');
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000);
  v_due uuid[];
  v_count integer;
BEGIN
  IF v_context IS NULL OR v_context::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'payout accounts are purged only for the transaction tenant'
      USING ERRCODE = '42501';
  END IF;

  -- The shared form of the tenant's retention lock (sql/1160): creating a hold
  -- takes the exclusive form, so none can appear until this transaction ends,
  -- whoever calls this function.
  PERFORM pg_advisory_xact_lock_shared(890417234, hashtext(p_tenant_id::text));

  SELECT coalesce(array_agg(x.id), '{}') INTO v_due
    FROM (
      SELECT a.id
        FROM awcms_hr_payout_accounts a
       WHERE a.tenant_id = p_tenant_id
         AND a.status = 'retired'
         AND a.retired_at <= now() - interval '180 days'
         AND awcms_hr_payroll_payout_account_purgeable(a.tenant_id, a.id)
       ORDER BY a.retired_at, a.id
       LIMIT v_limit
    ) x;

  -- Only an explicit FALSE deletes.
  IF p_dry_run IS DISTINCT FROM false THEN
    RETURN cardinality(v_due);
  END IF;

  DELETE FROM awcms_hr_payout_accounts
   WHERE tenant_id = p_tenant_id AND id = ANY (v_due);
  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN v_count;
END;
$awcms_hr_payroll$;

REVOKE ALL ON FUNCTION awcms_hr_payroll_payout_account_purgeable(uuid, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION awcms_hr_payroll_purge_retired_payout_accounts(uuid, integer, boolean)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION awcms_hr_payroll_purge_retired_payout_accounts(uuid, integer, boolean)
  TO awcms_worker;

-- The owner of the purge: exactly what its body, the predicate and the tenant
-- policies read, and one DELETE. A role is cluster wide, so creating it is
-- idempotent.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'awcms_payroll_retention'
  ) THEN
    CREATE ROLE awcms_payroll_retention
      NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

ALTER ROLE awcms_payroll_retention
  NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

GRANT USAGE ON SCHEMA public TO awcms_payroll_retention;

GRANT SELECT (id, tenant_id, employment_id, status, approved_at, retired_at)
  ON awcms_hr_payout_accounts TO awcms_payroll_retention;
GRANT DELETE ON awcms_hr_payout_accounts TO awcms_payroll_retention;
GRANT SELECT (tenant_id, run_id, employment_id, removed_at)
  ON awcms_hr_payroll_run_lines TO awcms_payroll_retention;
GRANT SELECT (tenant_id, id, approved_at, paid_at, cancelled_at)
  ON awcms_hr_payroll_runs TO awcms_payroll_retention;
GRANT SELECT (tenant_id, id, profile_id)
  ON awcms_hr_employments TO awcms_payroll_retention;
GRANT SELECT (tenant_id, status, descriptor_key)
  ON awcms_data_lifecycle_legal_holds TO awcms_payroll_retention;
GRANT SELECT (tenant_id, profile_id, status)
  ON awcms_processing_restrictions TO awcms_payroll_retention;

GRANT EXECUTE ON FUNCTION awcms_hr_payroll_payout_account_purgeable(uuid, uuid)
  TO awcms_payroll_retention;

-- Reassign so SECURITY DEFINER runs as that role and not as the migration role.
ALTER FUNCTION awcms_hr_payroll_purge_retired_payout_accounts(uuid, integer, boolean)
  OWNER TO awcms_payroll_retention;

COMMENT ON FUNCTION awcms_hr_payroll_purge_retired_payout_accounts(uuid, integer, boolean) IS
  'Issue #959. Deletes, or with p_dry_run counts, the payout accounts of the transaction tenant that were retired at least 180 days ago and never paid anybody, unless a legal hold or a processing restriction holds them. Returns a count and nothing else. The DELETE trigger asks the same predicate. EXECUTE for awcms_worker only.';

COMMENT ON TABLE awcms_hr_payout_accounts IS
  'payroll-boundary: Issue #959 / ADR-0137 — SENSITIVE (where a person is paid). The account number is stored as ciphertext, keyed hash and mask only; the keys are not in the database. Added by one person and approved by another, never by the person who is paid; facts immutable by trigger; removal is retired_at. A retired account that never paid anybody is deleted after 180 days (sql/1600); no other row is deleted.';
