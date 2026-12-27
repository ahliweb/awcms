-- `hr_payroll` phase 3, first slice: the segregation mode, compensation and
-- payroll periods (Issue #957, ADR-0132, ADR-0136; `docs/awcms/hr-payroll.md`
-- sections 7.1, 7.2 and 7.5). No run, no calculation, no payment, no payslip and
-- no payout account: those are later migrations.
--
-- ## What the database enforces, so a bug or a maintenance session cannot
--
--   * WHO ACTED IS THE DATABASE'S (finding PS-05). Every actor stamp is written
--     by a trigger from the transaction-local setting
--     `awcms.hr_payroll.actor_user_id`, which the handler sets from the session
--     it authorized. No setting, no write. A stamp sent by the caller is refused.
--     Limit: SQL that already runs as `awcms_app` can set it, so this stops a
--     handler mistake, not a compromised application role.
--   * MAKER, CHECKER, PAYEE (PS-01). A compensation version is approved by
--     somebody other than its proposer and is never proposed or decided by the
--     person it pays. "The same person" is the same login, the same profile or
--     the same principal; `awcms_identities.principal_id` alone is not enough, it
--     is nullable and one person may hold several logins.
--   * THE FACTS NEVER CHANGE. A correction is a new version. Nothing is deleted
--     or truncated. The triggers bind the owner of the tables too (ADR-0132
--     section 8); only a superuser TRUNCATE stays possible, an operator act that
--     the integration harness uses to reset every table (see sql/464).
--   * A LOCKED PERIOD IS CLOSED. A version whose date is on or before the last
--     day of any locked period is refused, because it would be the pay in force
--     in that period. Writers of the calendar and of compensation meet on ONE
--     advisory lock per tenant, so locking a period and approving a version
--     cannot pass each other. A mistyped period is VOIDED while it is still
--     open; that frees its month and its days, and it is final.
--   * STRICT BY DEFAULT. `awcms_hr_payroll_sod_mode()` is the one place that
--     reads the mode, for triggers and handlers alike. No row means `strict`.
--
-- ## Not in the database, on purpose
--
-- The mode itself binds runs, which do not exist yet. Two people holding
-- conflicting duties is refused where roles are assigned (`sodRules`).
--
-- ## Classification
--
-- `awcms_hr_compensation` is CONFIDENTIAL: a person's pay. The only links to a
-- person are the employment and the actor stamps. No name, identifier, account or
-- free text is stored; a reason is a code. All three tables carry the
-- `payroll-boundary` marker. `awcms_worker` gets nothing.

-- 1. The segregation mode of a tenant ------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_settings (
  tenant_id uuid PRIMARY KEY REFERENCES awcms_tenants (id),
  payroll_sod_mode text NOT NULL DEFAULT 'strict',
  -- Why the mode was set. A code, never free text.
  reason_code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  CONSTRAINT awcms_hr_payroll_settings_mode_check
    CHECK (payroll_sod_mode IN ('strict', 'relaxed')),
  CONSTRAINT awcms_hr_payroll_settings_reason_check
    CHECK (reason_code ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  CONSTRAINT awcms_hr_payroll_settings_updated_by_fkey
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_payroll_settings_updated_by_idx
  ON awcms_hr_payroll_settings (tenant_id, updated_by);

-- 2. Compensation versions -----------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_compensation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  employment_id uuid NOT NULL,
  -- 1, 2, 3 ... per employment, written by the trigger under a lock on the
  -- employment. The only order without a tie: two stamps can be equal.
  version integer NOT NULL,
  -- In force from this day until the next approved version. Several approved
  -- versions may share a date: the highest version is in force. It is also the one
  -- approved last, because one date has one open proposal at a time. That is how a
  -- wrong amount is corrected without changing a row.
  effective_from date NOT NULL,
  pay_basis text NOT NULL,
  base_amount numeric(20, 4) NOT NULL,
  currency_code char(3) NOT NULL,
  -- Required for a date in the past, when it is proposed and again when it is
  -- approved. "The past" is before today in the time zone of the tenant. A code,
  -- never free text.
  reason_code text,
  status text NOT NULL DEFAULT 'proposed',
  proposed_at timestamptz NOT NULL DEFAULT now(),
  proposed_by uuid NOT NULL,
  approved_at timestamptz,
  approved_by uuid,
  rejected_at timestamptz,
  rejected_by uuid,
  CONSTRAINT awcms_hr_compensation_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_compensation_version_key
    UNIQUE (tenant_id, employment_id, version),
  CONSTRAINT awcms_hr_compensation_pay_basis_check
    CHECK (pay_basis IN ('monthly', 'daily', 'hourly')),
  -- NaN is greater than every number in PostgreSQL, so the range refuses it too;
  -- it is named so that nobody has to know that.
  CONSTRAINT awcms_hr_compensation_amount_check
    CHECK (base_amount <> 'NaN' AND base_amount >= 0
           AND base_amount < 1000000000000),
  CONSTRAINT awcms_hr_compensation_currency_check
    CHECK (currency_code ~ '^[A-Z]{3}$'),
  CONSTRAINT awcms_hr_compensation_reason_check
    CHECK (reason_code IS NULL OR reason_code ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  CONSTRAINT awcms_hr_compensation_maker_checker_check
    CHECK (approved_by IS NULL OR approved_by <> proposed_by),
  CONSTRAINT awcms_hr_compensation_lifecycle_check
    CHECK (
      (status = 'proposed'
         AND approved_at IS NULL AND approved_by IS NULL
         AND rejected_at IS NULL AND rejected_by IS NULL)
      OR (status = 'approved'
         AND approved_at IS NOT NULL AND approved_by IS NOT NULL
         AND rejected_at IS NULL AND rejected_by IS NULL)
      OR (status = 'rejected'
         AND approved_at IS NULL AND approved_by IS NULL
         AND rejected_at IS NOT NULL AND rejected_by IS NOT NULL)
    ),
  CONSTRAINT awcms_hr_compensation_employment_fkey
    FOREIGN KEY (tenant_id, employment_id)
    REFERENCES awcms_hr_employments (tenant_id, id),
  CONSTRAINT awcms_hr_compensation_proposed_by_fkey
    FOREIGN KEY (tenant_id, proposed_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_compensation_approved_by_fkey
    FOREIGN KEY (tenant_id, approved_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_compensation_rejected_by_fkey
    FOREIGN KEY (tenant_id, rejected_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

-- One open proposal per employment and date, so the version numbers of one date
-- follow the order in which they were decided.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_compensation_open_key
  ON awcms_hr_compensation (tenant_id, employment_id, effective_from)
  WHERE status = 'proposed';
-- The history of an employment, and "what is in force on a date".
CREATE INDEX IF NOT EXISTS awcms_hr_compensation_employment_idx
  ON awcms_hr_compensation
    (tenant_id, employment_id, effective_from DESC, version DESC);
-- Newest first, the listing.
CREATE INDEX IF NOT EXISTS awcms_hr_compensation_list_idx
  ON awcms_hr_compensation (tenant_id, proposed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS awcms_hr_compensation_proposed_by_idx
  ON awcms_hr_compensation (tenant_id, proposed_by);
CREATE INDEX IF NOT EXISTS awcms_hr_compensation_approved_by_idx
  ON awcms_hr_compensation (tenant_id, approved_by) WHERE approved_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_compensation_rejected_by_idx
  ON awcms_hr_compensation (tenant_id, rejected_by) WHERE rejected_by IS NOT NULL;

-- 3. Payroll periods -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_payroll_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  period_key text NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  pay_date date NOT NULL,
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  locked_at timestamptz,
  locked_by uuid,
  voided_at timestamptz,
  voided_by uuid,
  -- Why it was voided. A code, never free text.
  void_reason_code text,
  CONSTRAINT awcms_hr_payroll_periods_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_periods_key_check
    CHECK (period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT awcms_hr_payroll_periods_dates_check
    CHECK (ends_on >= starts_on AND ends_on - starts_on < 62
           AND pay_date >= starts_on AND pay_date - ends_on <= 366),
  -- The key names the month the period starts or ends in, so a period of the 21st
  -- to the 20th can carry either month and no other.
  CONSTRAINT awcms_hr_payroll_periods_key_month_check
    CHECK (
      period_key IN (
        lpad(extract(year FROM starts_on)::integer::text, 4, '0') || '-'
          || lpad(extract(month FROM starts_on)::integer::text, 2, '0'),
        lpad(extract(year FROM ends_on)::integer::text, 4, '0') || '-'
          || lpad(extract(month FROM ends_on)::integer::text, 2, '0')
      )
    ),
  CONSTRAINT awcms_hr_payroll_periods_status_check
    CHECK (status IN ('open', 'locked', 'voided')),
  CONSTRAINT awcms_hr_payroll_periods_void_reason_check
    CHECK (void_reason_code IS NULL
           OR void_reason_code ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  CONSTRAINT awcms_hr_payroll_periods_lifecycle_check
    CHECK (
      num_nonnulls(locked_at, locked_by)
        = CASE WHEN status = 'locked' THEN 2 ELSE 0 END
      AND num_nonnulls(voided_at, voided_by, void_reason_code)
        = CASE WHEN status = 'voided' THEN 3 ELSE 0 END
    ),
  -- One calendar per tenant (btree_gist: sql/180). Weekly next to monthly staff
  -- is therefore not supported yet. A voided period holds no day.
  CONSTRAINT awcms_hr_payroll_periods_no_overlap
    EXCLUDE USING gist (
      tenant_id WITH =,
      daterange(starts_on, ends_on, '[]') WITH &&
    ) WHERE (status <> 'voided'),
  CONSTRAINT awcms_hr_payroll_periods_created_by_fkey
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_periods_locked_by_fkey
    FOREIGN KEY (tenant_id, locked_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_payroll_periods_voided_by_fkey
    FOREIGN KEY (tenant_id, voided_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

-- A month key is used once. A voided period gives it back.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_payroll_periods_live_key
  ON awcms_hr_payroll_periods (tenant_id, period_key) WHERE status <> 'voided';
-- The listing (latest period first), and "which locked period ends last".
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_periods_list_idx
  ON awcms_hr_payroll_periods (tenant_id, starts_on DESC, id DESC);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_periods_locked_idx
  ON awcms_hr_payroll_periods (tenant_id, ends_on DESC) WHERE status = 'locked';
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_periods_created_by_idx
  ON awcms_hr_payroll_periods (tenant_id, created_by);
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_periods_locked_by_idx
  ON awcms_hr_payroll_periods (tenant_id, locked_by) WHERE locked_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_payroll_periods_voided_by_idx
  ON awcms_hr_payroll_periods (tenant_id, voided_by) WHERE voided_by IS NOT NULL;

-- 4. Isolation and privileges --------------------------------------------------
ALTER TABLE awcms_hr_payroll_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_settings_tenant_isolation
  ON awcms_hr_payroll_settings
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_compensation ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_compensation FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_compensation_tenant_isolation
  ON awcms_hr_compensation
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_payroll_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_payroll_periods FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_payroll_periods_tenant_isolation
  ON awcms_hr_payroll_periods
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_hr_payroll_settings FROM awcms_app;
REVOKE DELETE, TRUNCATE ON awcms_hr_compensation FROM awcms_app;
REVOKE DELETE, TRUNCATE ON awcms_hr_payroll_periods FROM awcms_app;
REVOKE ALL ON awcms_hr_payroll_settings FROM awcms_worker;
REVOKE ALL ON awcms_hr_compensation FROM awcms_worker;
REVOKE ALL ON awcms_hr_payroll_periods FROM awcms_worker;

-- 5. Shared rules --------------------------------------------------------------
-- BEGIN/END below are PL/pgSQL block delimiters inside dollar-quoted bodies, not
-- transaction control. All functions run as the invoker, so RLS binds what they
-- read.

-- The mode of a tenant. The ONE reader: a missing row is `strict` here, so it is
-- `strict` for every trigger and every handler.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_sod_mode(p_tenant uuid)
RETURNS text
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  RETURN COALESCE(
    (SELECT s.payroll_sod_mode
       FROM awcms_hr_payroll_settings s
      WHERE s.tenant_id = p_tenant),
    'strict'
  );
END;
$awcms_hr_payroll$;

-- Who acts in this transaction. Refuses when nobody was named or when the named
-- login is not an active user of the tenant.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_actor(p_tenant uuid)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid := NULLIF(
    current_setting('awcms.hr_payroll.actor_user_id', true), '')::uuid;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION
      'awcms_hr_payroll: no actor is set for this transaction (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM awcms_tenant_users u
     WHERE u.tenant_id = p_tenant AND u.id = v_actor AND u.status = 'active'
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll: the actor is not an active user of this tenant (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  RETURN v_actor;
END;
$awcms_hr_payroll$;

-- Two logins of one person: the same login, profile or principal. ONE hop: if A
-- shares a profile with B and B shares a principal with C, then A and C are two
-- people here. `identity_id` and `profile_id` are NOT NULL (sql/004), so a missing
-- link cannot hide a match; only `principal_id` may be empty.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_same_person(
  p_tenant uuid, p_one uuid, p_other uuid
)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  RETURN p_one = p_other OR EXISTS (
    SELECT 1
      FROM awcms_tenant_users u1
      JOIN awcms_identities i1
        ON i1.tenant_id = u1.tenant_id AND i1.id = u1.identity_id
      JOIN awcms_tenant_users u2
        ON u2.tenant_id = u1.tenant_id AND u2.id = p_other
      JOIN awcms_identities i2
        ON i2.tenant_id = u2.tenant_id AND i2.id = u2.identity_id
     WHERE u1.tenant_id = p_tenant AND u1.id = p_one
       AND (i1.profile_id = i2.profile_id OR i1.principal_id = i2.principal_id)
  );
END;
$awcms_hr_payroll$;

-- Is this login the person who is paid by this employment? By the linked login,
-- the login that was linked before, the profile, or a principal shared with any
-- login of that profile.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_is_payee(
  p_tenant uuid, p_user uuid, p_employment uuid
)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  RETURN EXISTS (
    SELECT 1
      FROM awcms_hr_employments e
      JOIN awcms_tenant_users u
        ON u.tenant_id = e.tenant_id AND u.id = p_user
      JOIN awcms_identities i
        ON i.tenant_id = u.tenant_id AND i.id = u.identity_id
     WHERE e.tenant_id = p_tenant AND e.id = p_employment
       AND (
         e.tenant_user_id = p_user
         OR e.last_tenant_user_id = p_user
         OR e.profile_id = i.profile_id
         OR EXISTS (
           SELECT 1 FROM awcms_identities paid
            WHERE paid.tenant_id = e.tenant_id
              AND paid.profile_id = e.profile_id
              AND paid.principal_id = i.principal_id
         )
       )
  );
END;
$awcms_hr_payroll$;

-- Today in the time zone of the tenant. The settings API stores any text, and
-- PostgreSQL would also accept a POSIX offset ("XYZ+100"), which moves the day by
-- up to a week. Only a name in pg_timezone_names counts (as in sql/180), in any case,
-- because the application reads names that way; anything else, like a missing row, reads
-- as the default of the column.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_today(p_tenant uuid)
RETURNS date
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_zone text := (
    SELECT s.timezone
      FROM awcms_tenant_settings s
     WHERE s.tenant_id = p_tenant
       AND EXISTS (SELECT 1 FROM pg_timezone_names z
                    WHERE lower(z.name) = lower(s.timezone))
  );
BEGIN
  RETURN (clock_timestamp() AT TIME ZONE COALESCE(v_zone, 'Asia/Jakarta'))::date;
END;
$awcms_hr_payroll$;

-- One lock per tenant. A change of the calendar or of the segregation mode takes
-- it alone; a write that depends on them shares it. Held to the end of the
-- transaction. It rests on READ COMMITTED: once granted, the next statement sees
-- what the previous holder committed. An older snapshot would not, so any other
-- isolation level is refused (as sql/184 does for shifts).
CREATE OR REPLACE FUNCTION awcms_hr_payroll_tenant_lock(
  p_tenant uuid, p_exclusive boolean
)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_key bigint := hashtextextended('hr_payroll:' || p_tenant::text, 0);
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll: payroll writes require READ COMMITTED isolation (Issue #957)'
      USING ERRCODE = '25000';
  END IF;

  IF p_exclusive THEN
    PERFORM pg_advisory_xact_lock(v_key);
  ELSE
    PERFORM pg_advisory_xact_lock_shared(v_key);
  END IF;
END;
$awcms_hr_payroll$;

-- 6. Guards --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION awcms_hr_payroll_no_truncate_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  -- Only a superuser, which is an operator act (sql/169 and sql/464 explain why).
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = current_user AND rolsuper
  ) THEN
    RETURN NULL;
  END IF;

  RAISE EXCEPTION '%: payroll records are never deleted (Issue #957)', TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_settings_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_settings: payroll records are never deleted (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  v_actor := awcms_hr_payroll_actor(NEW.tenant_id);
  PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, true);

  IF TG_OP = 'INSERT' THEN
    IF NEW.updated_by IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_settings: an actor stamp is written by the database only (Issue #957)'
        USING ERRCODE = '55000';
    END IF;

    NEW.created_at := now();
  ELSIF NEW.updated_by IS DISTINCT FROM OLD.updated_by
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_settings: an actor stamp is written by the database only (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  NEW.updated_by := v_actor;
  NEW.updated_at := now();

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_compensation_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid;
  v_emp awcms_hr_employments%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_compensation: payroll records are never deleted (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed' THEN
      RAISE EXCEPTION
        'awcms_hr_compensation: a version is born proposed (Issue #957)'
        USING ERRCODE = '55000';
    END IF;

    IF NEW.proposed_by IS NOT NULL OR NEW.approved_by IS NOT NULL
       OR NEW.approved_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
       OR NEW.rejected_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_compensation: a stamp is written by the database only (Issue #957)'
        USING ERRCODE = '55000';
    END IF;

    IF NEW.version IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_compensation: the version number is written by the database only (Issue #957)'
        USING ERRCODE = '55000';
    END IF;
  ELSE
    IF (to_jsonb(NEW) - ARRAY['status', 'approved_at', 'approved_by',
                              'rejected_at', 'rejected_by'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status', 'approved_at', 'approved_by',
                              'rejected_at', 'rejected_by']) THEN
      RAISE EXCEPTION
        'awcms_hr_compensation row %: the facts of a version are immutable (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF NOT (OLD.status = 'proposed' AND NEW.status IN ('approved', 'rejected')) THEN
      RAISE EXCEPTION
        'awcms_hr_compensation row %: % -> % is not a permitted transition (Issue #957)',
        OLD.id, OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;

    IF NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL
       OR NEW.rejected_by IS NOT NULL OR NEW.rejected_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_compensation: a stamp is written by the database only (Issue #957)'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  v_actor := awcms_hr_payroll_actor(NEW.tenant_id);

  -- FOR NO KEY UPDATE: a concurrent end, deletion or re-link of the employment
  -- queues behind this transaction, and so does a second writer of its versions.
  SELECT * INTO v_emp
    FROM awcms_hr_employments
   WHERE tenant_id = NEW.tenant_id AND id = NEW.employment_id
   FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'awcms_hr_compensation: the employment was not found (Issue #957)'
      USING ERRCODE = '23503';
  END IF;

  IF awcms_hr_payroll_is_payee(NEW.tenant_id, v_actor, NEW.employment_id) THEN
    RAISE EXCEPTION
      'awcms_hr_compensation: nobody proposes or decides their own compensation (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  -- A rejection changes nobody's pay, so it stays possible for a deleted
  -- employment and for a period that was locked in the meantime.
  IF NEW.status = 'rejected' THEN
    NEW.rejected_by := v_actor;
    NEW.rejected_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF v_emp.deleted_at IS NOT NULL
     OR NEW.effective_from < v_emp.hired_on
     OR (v_emp.terminated_on IS NOT NULL
         AND NEW.effective_from > v_emp.terminated_on) THEN
    RAISE EXCEPTION
      'awcms_hr_compensation: the date is not inside a live employment (Issue #957)'
      USING ERRCODE = '23514';
  END IF;

  PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, false);

  IF EXISTS (
    SELECT 1 FROM awcms_hr_payroll_periods p
     WHERE p.tenant_id = NEW.tenant_id
       AND p.status = 'locked'
       AND p.ends_on >= NEW.effective_from
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_compensation: the date would change the pay of a locked period (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  -- At approval too: a date may pass while the proposal waits.
  IF NEW.reason_code IS NULL
     AND NEW.effective_from < awcms_hr_payroll_today(NEW.tenant_id) THEN
    RAISE EXCEPTION
      'awcms_hr_compensation: a date in the past needs a reason code (Issue #957)'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.version := 1 + COALESCE(
      (SELECT max(c.version) FROM awcms_hr_compensation c
        WHERE c.tenant_id = NEW.tenant_id AND c.employment_id = NEW.employment_id),
      0
    );
    NEW.proposed_by := v_actor;
    NEW.proposed_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF awcms_hr_payroll_same_person(NEW.tenant_id, v_actor, OLD.proposed_by) THEN
    RAISE EXCEPTION
      'awcms_hr_compensation row %: the person who proposed it cannot approve it (Issue #957)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  NEW.approved_by := v_actor;
  NEW.approved_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE OR REPLACE FUNCTION awcms_hr_payroll_periods_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_periods: payroll records are never deleted (Issue #957)'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_periods: a period is born open (Issue #957)'
        USING ERRCODE = '55000';
    END IF;

    IF NEW.created_by IS NOT NULL OR NEW.locked_by IS NOT NULL
       OR NEW.locked_at IS NOT NULL OR NEW.voided_by IS NOT NULL
       OR NEW.voided_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_periods: a stamp is written by the database only (Issue #957)'
        USING ERRCODE = '55000';
    END IF;
  ELSE
    IF (to_jsonb(NEW) - ARRAY['status', 'locked_at', 'locked_by', 'voided_at',
                              'voided_by', 'void_reason_code'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status', 'locked_at', 'locked_by', 'voided_at',
                              'voided_by', 'void_reason_code']) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_periods row %: the facts of a period are immutable (Issue #957)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF NOT (OLD.status = 'open' AND NEW.status IN ('locked', 'voided')) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_periods row %: % -> % is not a permitted transition (Issue #957)',
        OLD.id, OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;

    IF NEW.locked_by IS NOT NULL OR NEW.locked_at IS NOT NULL
       OR NEW.voided_by IS NOT NULL OR NEW.voided_at IS NOT NULL THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_periods: a stamp is written by the database only (Issue #957)'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  v_actor := awcms_hr_payroll_actor(NEW.tenant_id);
  PERFORM awcms_hr_payroll_tenant_lock(NEW.tenant_id, true);

  IF TG_OP = 'INSERT' THEN
    NEW.created_by := v_actor;
    NEW.created_at := clock_timestamp();
  ELSIF NEW.status = 'locked' THEN
    NEW.locked_by := v_actor;
    NEW.locked_at := clock_timestamp();
  ELSE
    NEW.voided_by := v_actor;
    NEW.voided_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payroll_settings_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_settings
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_settings_guard();
CREATE TRIGGER awcms_hr_payroll_settings_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_settings
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

CREATE TRIGGER awcms_hr_compensation_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_compensation
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_compensation_guard();
CREATE TRIGGER awcms_hr_compensation_no_truncate
  BEFORE TRUNCATE ON awcms_hr_compensation
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

CREATE TRIGGER awcms_hr_payroll_periods_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_payroll_periods
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_periods_guard();
CREATE TRIGGER awcms_hr_payroll_periods_no_truncate
  BEFORE TRUNCATE ON awcms_hr_payroll_periods
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_payroll_no_truncate_guard();

COMMENT ON TABLE awcms_hr_payroll_settings IS
  'payroll-boundary: Issue #957 / ADR-0136 — internal. The segregation-of-duties mode of a tenant (strict or relaxed) with a reason code. No row means strict; read it through awcms_hr_payroll_sod_mode() only. No person and no amount.';
COMMENT ON TABLE awcms_hr_compensation IS
  'payroll-boundary: Issue #957 / ADR-0132 — CONFIDENTIAL (a person''s pay). Append-only versions per employment: facts immutable by trigger, proposed by one person and approved by another, never by the person who is paid; actor stamps are written by the database.';
COMMENT ON TABLE awcms_hr_payroll_periods IS
  'payroll-boundary: Issue #957 / ADR-0132 — internal. The payroll calendar of a tenant: no overlap, facts immutable, open then locked or voided, no way back. A voided period (a typing mistake) holds no month and no day. No person and no amount.';
