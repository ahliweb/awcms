-- `hr_payroll`: effective-dated pay rule sets and versions (Issue #958,
-- ADR-0132, ADR-0201; `docs/awcms/hr-payroll.md` section 7.3). NO RATE, CEILING,
-- CATEGORY OR REGULATION IS SHIPPED, here or in any seed: a tenant writes its own
-- rules and is responsible for their content.
--
-- ## Outside the payroll family, on purpose
--
-- These two tables hold the terms a tenant applies to everybody: no person who is
-- paid and nobody's pay. Like `awcms_hr_commission_rules` they are a reasoned
-- entry of `PAYROLL_OWNED_NON_PAYROLL_TABLES`. A relation outside the family may
-- not call a family function (`payroll:sql-boundary:check`), so the actor, the
-- "same person" test and the truncate guard are spelled again below.
--
-- ## What the database enforces
--
--   * A version is born a draft. Only its author edits a draft, and every edit
--     raises `revision`, so a publisher can name what was read.
--   * A second person publishes it: neither the author nor the last editor, also not
--     behind another login of the same person.
--   * A published version never changes, for anybody. A correction or a later
--     rule is a new version.
--   * AT MOST ONE VERSION IS IN FORCE ON A DATE, by the order of selection rather
--     than by closing a window: among the published versions of a set that start
--     on or before the date, the one with the latest `effective_from` wins, and of
--     those the one published last. If the winner has ended (`effective_to`,
--     EXCLUSIVE), no version is in force: an earlier one does not come back.
--   * The actor stamps, the version number and the revision are written here and
--     refused from a caller. Nothing is deleted.
--
-- The application may only READ both tables. The change that brings the routes
-- grants INSERT and UPDATE, and has to bring the recorded decision on finalized
-- runs that a back-dated publication requires (Issue #958).

-- 1. Rule sets -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_pay_rule_sets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  code text NOT NULL,
  -- Which date of a calculation picks the version.
  selection_basis text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  CONSTRAINT awcms_hr_pay_rule_sets_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_pay_rule_sets_code_key UNIQUE (tenant_id, code),
  CONSTRAINT awcms_hr_pay_rule_sets_code_check
    CHECK (code ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  CONSTRAINT awcms_hr_pay_rule_sets_selection_basis_check
    CHECK (selection_basis IN ('due_date', 'work_period', 'contribution_month')),
  CONSTRAINT awcms_hr_pay_rule_sets_created_by_fkey
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_sets_list_idx
  ON awcms_hr_pay_rule_sets (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_sets_created_by_idx
  ON awcms_hr_pay_rule_sets (tenant_id, created_by);

-- 2. Rule versions -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_pay_rule_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  rule_set_id uuid NOT NULL,
  -- Counts up per set, and per edit of a draft. Both written by the trigger.
  version integer NOT NULL,
  revision integer NOT NULL,
  calculation_kind text NOT NULL,
  -- The shape per kind is validated by the engine, which refuses what it cannot
  -- read (`domain/hr-payroll-pay-rules.ts`).
  parameters jsonb NOT NULL,
  -- Rounding of the base before it is used; both empty means it is not rounded.
  base_rounding_mode text,
  base_rounding_unit numeric(20, 4),
  result_rounding_mode text NOT NULL,
  result_rounding_unit numeric(20, 4) NOT NULL,
  effective_from date NOT NULL,
  -- EXCLUSIVE, as in `awcms_tax_rule_versions`. Empty: no end.
  effective_to date,
  transition_note text,
  -- The provision or agreement the tenant relies on, in its own words.
  citation text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  published_at timestamptz,
  published_by uuid,
  CONSTRAINT awcms_hr_pay_rule_versions_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_pay_rule_versions_number_key
    UNIQUE (tenant_id, rule_set_id, version),
  CONSTRAINT awcms_hr_pay_rule_versions_kind_check
    CHECK (calculation_kind IN
      ('fixed', 'percent', 'progressive_bracket', 'lookup')),
  CONSTRAINT awcms_hr_pay_rule_versions_parameters_check
    CHECK (jsonb_typeof(parameters) = 'object'
           AND octet_length(parameters::text) <= 65536),
  CONSTRAINT awcms_hr_pay_rule_versions_base_rounding_check
    CHECK (num_nonnulls(base_rounding_mode, base_rounding_unit) IN (0, 2)
           AND (base_rounding_mode IS NULL
                OR (base_rounding_mode IN ('half_up', 'half_even', 'down', 'up')
                    AND base_rounding_unit > 0
                    -- NaN is above every number, so it is named as well.
                    AND base_rounding_unit <> 'NaN'
                    AND base_rounding_unit < 1000000000000))),
  CONSTRAINT awcms_hr_pay_rule_versions_result_rounding_check
    CHECK (result_rounding_mode IN ('half_up', 'half_even', 'down', 'up')
           AND result_rounding_unit > 0
           AND result_rounding_unit <> 'NaN'
           AND result_rounding_unit < 1000000000000),
  CONSTRAINT awcms_hr_pay_rule_versions_window_check
    CHECK (isfinite(effective_from)
           AND (effective_to IS NULL
                OR (isfinite(effective_to) AND effective_to > effective_from))),
  CONSTRAINT awcms_hr_pay_rule_versions_transition_note_check
    CHECK (transition_note IS NULL
           OR (char_length(transition_note) BETWEEN 3 AND 500
               AND transition_note = btrim(transition_note)
               AND transition_note !~ '[[:cntrl:]]')),
  CONSTRAINT awcms_hr_pay_rule_versions_citation_check
    CHECK (char_length(citation) BETWEEN 3 AND 500
           AND citation = btrim(citation)
           AND citation !~ '[[:cntrl:]]'),
  CONSTRAINT awcms_hr_pay_rule_versions_status_check
    CHECK (status IN ('draft', 'published')),
  CONSTRAINT awcms_hr_pay_rule_versions_publisher_not_author_check
    CHECK (published_by IS NULL
           OR (published_by <> created_by AND published_by <> updated_by)),
  CONSTRAINT awcms_hr_pay_rule_versions_lifecycle_check
    CHECK (num_nonnulls(published_at, published_by)
           = CASE WHEN status = 'published' THEN 2 ELSE 0 END),
  CONSTRAINT awcms_hr_pay_rule_versions_rule_set_fkey
    FOREIGN KEY (tenant_id, rule_set_id)
    REFERENCES awcms_hr_pay_rule_sets (tenant_id, id),
  CONSTRAINT awcms_hr_pay_rule_versions_created_by_fkey
    FOREIGN KEY (tenant_id, created_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_pay_rule_versions_updated_by_fkey
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_pay_rule_versions_published_by_fkey
    FOREIGN KEY (tenant_id, published_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_versions_in_force_idx
  ON awcms_hr_pay_rule_versions
    (tenant_id, rule_set_id, effective_from DESC, published_at DESC)
  WHERE status = 'published';
CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_versions_list_idx
  ON awcms_hr_pay_rule_versions (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_versions_created_by_idx
  ON awcms_hr_pay_rule_versions (tenant_id, created_by);
CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_versions_updated_by_idx
  ON awcms_hr_pay_rule_versions (tenant_id, updated_by);
CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_versions_published_by_idx
  ON awcms_hr_pay_rule_versions (tenant_id, published_by)
  WHERE published_by IS NOT NULL;

-- 3. Row-level security and privileges -----------------------------------------
ALTER TABLE awcms_hr_pay_rule_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_pay_rule_sets FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_pay_rule_sets_tenant_isolation
  ON awcms_hr_pay_rule_sets
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_pay_rule_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_pay_rule_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_pay_rule_versions_tenant_isolation
  ON awcms_hr_pay_rule_versions
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON awcms_hr_pay_rule_sets FROM awcms_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON awcms_hr_pay_rule_versions FROM awcms_app;
REVOKE ALL ON awcms_hr_pay_rule_sets FROM awcms_worker;
REVOKE ALL ON awcms_hr_pay_rule_versions FROM awcms_worker;

-- 4. Functions -----------------------------------------------------------------
-- Who acts in this transaction. Refuses when nobody was named or when the named
-- login is not an active user of the tenant.
CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_actor(p_tenant uuid)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
DECLARE
  v_actor uuid := NULLIF(
    current_setting('awcms.hr_payroll.actor_user_id', true), '')::uuid;
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM awcms_tenant_users u
     WHERE u.tenant_id = p_tenant AND u.id = v_actor AND u.status = 'active'
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rules: an active user of this tenant must be named as the actor (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  RETURN v_actor;
END;
$awcms_hr_pay_rule$;

-- Two logins of one person: the same login, profile or principal, one hop. The
-- same test as for the rest of pay (`sql/1151`).
CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_same_person(
  p_tenant uuid, p_one uuid, p_other uuid
)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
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
$awcms_hr_pay_rule$;

-- A set is written once. Its basis and code never change.
CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_sets_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_sets: a rule set is never changed or deleted (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.created_by IS NOT NULL THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_sets: a stamp is written by the database only (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  NEW.created_by := awcms_hr_pay_rule_actor(NEW.tenant_id);
  NEW.created_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_pay_rule$;

CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_versions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_versions: a rule version is never deleted (Issue #958)'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft'
       OR num_nonnulls(NEW.version, NEW.revision, NEW.created_by,
            NEW.updated_by, NEW.published_at, NEW.published_by) > 0 THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions: a version is born a draft, and its numbers and stamps are written by the database only (Issue #958)'
        USING ERRCODE = '55000';
    END IF;
  ELSE
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions row %: a published version is immutable (Issue #958)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    IF NEW.status = 'published' THEN
      -- Publishing changes nothing but the state: what was read is what is put
      -- into force.
      IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
        RAISE EXCEPTION
          'awcms_hr_pay_rule_versions row %: publishing changes no other column (Issue #958)', OLD.id
          USING ERRCODE = '55000';
      END IF;
    ELSIF ROW(NEW.id, NEW.tenant_id, NEW.rule_set_id, NEW.version, NEW.revision,
              NEW.created_at, NEW.created_by, NEW.updated_at, NEW.updated_by,
              NEW.published_at, NEW.published_by)
          IS DISTINCT FROM
          ROW(OLD.id, OLD.tenant_id, OLD.rule_set_id, OLD.version, OLD.revision,
              OLD.created_at, OLD.created_by, OLD.updated_at, OLD.updated_by,
              OLD.published_at, OLD.published_by) THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions row %: an edit of a draft changes its terms only (Issue #958)', OLD.id
        USING ERRCODE = '55000';
    END IF;
  END IF;

  v_actor := awcms_hr_pay_rule_actor(NEW.tenant_id);

  -- One writer at a time per tenant, so a number is taken once and publications
  -- are ordered. Under an older snapshot that would not hold.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_versions: writes require READ COMMITTED isolation (Issue #958)'
      USING ERRCODE = '25000';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('hr_pay_rules:' || NEW.tenant_id::text, 0));

  IF TG_OP = 'INSERT' THEN
    NEW.version := 1 + COALESCE(
      (SELECT max(v.version) FROM awcms_hr_pay_rule_versions v
        WHERE v.tenant_id = NEW.tenant_id AND v.rule_set_id = NEW.rule_set_id),
      0
    );
    NEW.revision := 1;
    NEW.created_by := v_actor;
    NEW.created_at := clock_timestamp();
    NEW.updated_by := v_actor;
    NEW.updated_at := NEW.created_at;
  ELSIF NEW.status = 'published' THEN
    -- The last editor too: the logins of one person may have been joined when
    -- the draft was edited and be told apart by now.
    IF awcms_hr_pay_rule_same_person(NEW.tenant_id, v_actor, OLD.created_by)
       OR awcms_hr_pay_rule_same_person(NEW.tenant_id, v_actor, OLD.updated_by) THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions row %: the person who drafted or edited it cannot publish it (Issue #958)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    NEW.published_by := v_actor;
    NEW.published_at := clock_timestamp();
  ELSE
    IF NOT awcms_hr_pay_rule_same_person(NEW.tenant_id, v_actor, OLD.created_by) THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_versions row %: only its author edits a draft (Issue #958)', OLD.id
        USING ERRCODE = '55000';
    END IF;

    NEW.revision := OLD.revision + 1;
    NEW.updated_by := v_actor;
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$awcms_hr_pay_rule$;

CREATE OR REPLACE FUNCTION awcms_hr_pay_rules_no_truncate_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
BEGIN
  -- Only a superuser, which is an operator act (as in sql/1151).
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
     WHERE rolname = current_user AND rolsuper
  ) THEN
    RETURN NULL;
  END IF;

  RAISE EXCEPTION '%: pay rules are never deleted (Issue #958)', TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$awcms_hr_pay_rule$;

CREATE TRIGGER awcms_hr_pay_rule_sets_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_pay_rule_sets
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_pay_rule_sets_guard();
CREATE TRIGGER awcms_hr_pay_rule_sets_no_truncate
  BEFORE TRUNCATE ON awcms_hr_pay_rule_sets
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_pay_rules_no_truncate_guard();

CREATE TRIGGER awcms_hr_pay_rule_versions_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_pay_rule_versions
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_pay_rule_versions_guard();
CREATE TRIGGER awcms_hr_pay_rule_versions_no_truncate
  BEFORE TRUNCATE ON awcms_hr_pay_rule_versions
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_pay_rules_no_truncate_guard();

COMMENT ON TABLE awcms_hr_pay_rule_sets IS
  'Issue #958 / ADR-0132: internal. The pay rule sets of a tenant: a code and the date that picks a version. No person who is paid and no amount of pay.';
COMMENT ON TABLE awcms_hr_pay_rule_versions IS
  'Issue #958 / ADR-0132: internal. Effective-dated terms a tenant wrote, with the citation it relies on: drafted by one person, published by another, immutable once published. The platform ships none.';
