-- `hr_payroll`: what a regular run needs to be told before it can be calculated
-- (Issue #960; `docs/awcms/hr-payroll.md` section 7.3; owner decisions of 1 January
-- 2027). No rate, ceiling, category or regulation is shipped here, and nothing here
-- calculates a run.
--
-- ## What the database enforces
--
--   * A new `earning` set says whether its line counts in the gross base and in the
--     taxable base. Another set may name the base (`gross` or `taxable`) that its
--     rules are computed from, and has to before one of its versions is anything but
--     `fixed`. A set is never updated (`sql/1240`), so neither ever changes.
--   * A set may declare `deduction`; its element code is then the code of a
--     deduction type.
--   * The tenant states once whether base pay counts in the two bases, and the unit a
--     prorated base pay is rounded to. There is no default.
--   * A set is retired from a date by two people: one proposes, another confirms,
--     also behind other logins. A confirmed retirement never changes.
--
-- All three are terms for everybody: no person who is paid and no amount of pay, so
-- the new tables are outside the payroll family, like the pay rules (`sql/1240`).
--
-- A set created before this migration has no flags and cannot get them.
--
-- ## Not enforced here
--
-- A retirement dated before a finalized run that used the set is refused by the
-- application under the payroll lock of the tenant, not by a trigger: a relation
-- outside the payroll family may not read a run.

-- 1. Declarations of a set -----------------------------------------------------
ALTER TABLE awcms_hr_pay_rule_sets
  ADD COLUMN counts_in_gross boolean,
  ADD COLUMN counts_in_taxable boolean,
  ADD COLUMN rule_base text;

ALTER TABLE awcms_hr_pay_rule_sets
  DROP CONSTRAINT awcms_hr_pay_rule_sets_element_check;

-- NOT VALID: the rows that exist stay; every new row is checked.
ALTER TABLE awcms_hr_pay_rule_sets
  ADD CONSTRAINT awcms_hr_pay_rule_sets_element_check
  CHECK (element_kind IS NOT NULL AND element_code IS NOT NULL
         AND element_kind IN ('earning', 'deduction', 'withholding',
                              'employer_contribution')
         AND element_code ~ '^[a-z][a-z0-9_.-]{0,39}$'
         AND element_code <> 'base_pay')
  NOT VALID;

ALTER TABLE awcms_hr_pay_rule_sets
  ADD CONSTRAINT awcms_hr_pay_rule_sets_bases_check
  CHECK (CASE WHEN element_kind = 'earning'
              THEN counts_in_gross IS NOT NULL AND counts_in_taxable IS NOT NULL
                   AND rule_base IS NULL
              ELSE counts_in_gross IS NULL AND counts_in_taxable IS NULL
                   AND (rule_base IS NULL OR rule_base IN ('gross', 'taxable'))
         END)
  NOT VALID;

-- A rule that is computed from a base needs the base of its set. An `earning` set
-- has none: the earnings form the bases. A set from before sql/1490 declares nothing.
-- A set with a confirmed retirement takes no new draft and no publication.
CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_versions_base_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
BEGIN
  -- A published version from before this migration stays changeable as sql/1240
  -- allows, so that a successor can still end it.
  IF TG_OP = 'UPDATE' AND OLD.status <> 'draft' THEN RETURN NEW; END IF;

  -- The lock of the pay rules, so that a confirmation at the same moment is seen.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('hr_pay_rules:' || NEW.tenant_id::text, 0));
  IF EXISTS (
    SELECT 1 FROM awcms_hr_pay_rule_set_retirements r
     WHERE r.tenant_id = NEW.tenant_id AND r.rule_set_id = NEW.rule_set_id
       AND r.status = 'confirmed'
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_versions: the set is retired, so it takes no draft and no publication (Issue #960)'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.calculation_kind <> 'fixed' AND EXISTS (
    SELECT 1 FROM awcms_hr_pay_rule_sets s
     WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.rule_set_id
       AND s.element_kind <> 'earning' AND s.rule_base IS NULL
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_versions: this set names no base, so it takes fixed rules only (Issue #960)'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$awcms_hr_pay_rule$;

CREATE TRIGGER awcms_hr_pay_rule_versions_base_guard
  BEFORE INSERT OR UPDATE ON awcms_hr_pay_rule_versions
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_pay_rule_versions_base_guard();

-- 2. What the tenant states for a calculation ----------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_pay_calculation_settings (
  tenant_id uuid PRIMARY KEY REFERENCES awcms_tenants (id),
  base_pay_counts_in_gross boolean NOT NULL,
  base_pay_counts_in_taxable boolean NOT NULL,
  -- A prorated base pay is rounded half up to a whole multiple of this.
  proration_rounding_unit numeric(20, 4) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL,
  -- NaN is above every number, so it is named as well.
  CONSTRAINT awcms_hr_pay_calculation_settings_unit_check
    CHECK (proration_rounding_unit > 0 AND proration_rounding_unit <> 'NaN'
           AND proration_rounding_unit < 1000000000000),
  CONSTRAINT awcms_hr_pay_calculation_settings_updated_by_fkey
    FOREIGN KEY (tenant_id, updated_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS awcms_hr_pay_calculation_settings_updated_by_idx
  ON awcms_hr_pay_calculation_settings (tenant_id, updated_by);

CREATE OR REPLACE FUNCTION awcms_hr_pay_calculation_settings_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_calculation_settings: the settings are changed, never deleted (Issue #960)'
      USING ERRCODE = '55000';
  END IF;

  NEW.updated_by := awcms_hr_pay_rule_actor(NEW.tenant_id);

  IF EXISTS (
    SELECT 1 FROM awcms_tenant_users u
     WHERE u.tenant_id = NEW.tenant_id AND u.id = NEW.updated_by
       AND u.principal_kind <> 'user'
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_pay_calculation_settings: a support session cannot set them (Issue #960)'
      USING ERRCODE = '55000';
  END IF;

  NEW.updated_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_pay_rule$;

CREATE TRIGGER awcms_hr_pay_calculation_settings_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_pay_calculation_settings
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_pay_calculation_settings_guard();
CREATE TRIGGER awcms_hr_pay_calculation_settings_no_truncate
  BEFORE TRUNCATE ON awcms_hr_pay_calculation_settings
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_pay_rules_no_truncate_guard();

-- 3. The dated retirement of a set ---------------------------------------------
CREATE TABLE IF NOT EXISTS awcms_hr_pay_rule_set_retirements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES awcms_tenants (id),
  rule_set_id uuid NOT NULL,
  -- The first day on which the set no longer applies.
  retired_from date NOT NULL,
  reason_code text NOT NULL,
  status text NOT NULL DEFAULT 'proposed',
  requested_at timestamptz NOT NULL DEFAULT now(),
  requested_by uuid NOT NULL,
  confirmed_at timestamptz,
  confirmed_by uuid,
  withdrawn_at timestamptz,
  withdrawn_by uuid,
  CONSTRAINT awcms_hr_pay_rule_set_retirements_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT awcms_hr_pay_rule_set_retirements_date_check
    CHECK (isfinite(retired_from)),
  CONSTRAINT awcms_hr_pay_rule_set_retirements_reason_check
    CHECK (reason_code ~ '^[a-z][a-z0-9_.-]{0,39}$'),
  CONSTRAINT awcms_hr_pay_rule_set_retirements_two_people_check
    CHECK (confirmed_by IS NULL OR confirmed_by <> requested_by),
  CONSTRAINT awcms_hr_pay_rule_set_retirements_lifecycle_check
    CHECK (
      status IN ('proposed', 'confirmed', 'withdrawn')
      AND num_nonnulls(confirmed_at, confirmed_by)
        = CASE WHEN status = 'confirmed' THEN 2 ELSE 0 END
      AND num_nonnulls(withdrawn_at, withdrawn_by)
        = CASE WHEN status = 'withdrawn' THEN 2 ELSE 0 END
    ),
  CONSTRAINT awcms_hr_pay_rule_set_retirements_rule_set_fkey
    FOREIGN KEY (tenant_id, rule_set_id)
    REFERENCES awcms_hr_pay_rule_sets (tenant_id, id),
  CONSTRAINT awcms_hr_pay_rule_set_retirements_requested_by_fkey
    FOREIGN KEY (tenant_id, requested_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_pay_rule_set_retirements_confirmed_by_fkey
    FOREIGN KEY (tenant_id, confirmed_by)
    REFERENCES awcms_tenant_users (tenant_id, id),
  CONSTRAINT awcms_hr_pay_rule_set_retirements_withdrawn_by_fkey
    FOREIGN KEY (tenant_id, withdrawn_by)
    REFERENCES awcms_tenant_users (tenant_id, id)
);

-- One retirement of a set is open or in force. A withdrawn one leaves its place.
CREATE UNIQUE INDEX IF NOT EXISTS awcms_hr_pay_rule_set_retirements_live_key
  ON awcms_hr_pay_rule_set_retirements (tenant_id, rule_set_id)
  WHERE status <> 'withdrawn';
CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_set_retirements_set_idx
  ON awcms_hr_pay_rule_set_retirements (tenant_id, rule_set_id);
CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_set_retirements_requested_by_idx
  ON awcms_hr_pay_rule_set_retirements (tenant_id, requested_by);
CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_set_retirements_confirmed_by_idx
  ON awcms_hr_pay_rule_set_retirements (tenant_id, confirmed_by)
  WHERE confirmed_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS awcms_hr_pay_rule_set_retirements_withdrawn_by_idx
  ON awcms_hr_pay_rule_set_retirements (tenant_id, withdrawn_by)
  WHERE withdrawn_by IS NOT NULL;

CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_set_retirements_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
DECLARE
  v_actor uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_set_retirements: a retirement is never deleted (Issue #960)'
      USING ERRCODE = '55000';
  END IF;

  v_actor := awcms_hr_pay_rule_actor(NEW.tenant_id);

  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_set_retirements: writes require READ COMMITTED isolation (Issue #960)'
      USING ERRCODE = '25000';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('hr_pay_rules:' || NEW.tenant_id::text, 0));

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed'
       OR num_nonnulls(NEW.requested_by, NEW.confirmed_at, NEW.confirmed_by,
            NEW.withdrawn_at, NEW.withdrawn_by) > 0 THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_set_retirements: a retirement is born proposed, and its stamps are written by the database only (Issue #960)'
        USING ERRCODE = '55000';
    END IF;

    -- Counted per person, also behind other logins, and over a window: nobody can
    -- use a set up for another holder of the permission, or for good.
    IF (SELECT count(*) FROM awcms_hr_pay_rule_set_retirements r
         WHERE r.tenant_id = NEW.tenant_id
           AND r.rule_set_id = NEW.rule_set_id
           AND r.requested_at > clock_timestamp() - interval '24 hours'
           AND awcms_hr_pay_rule_same_person(
                 NEW.tenant_id, v_actor, r.requested_by)) >= 5 THEN
      RAISE EXCEPTION
        'awcms_hr_pay_rule_set_retirements: one person proposes the retirement of a set at most 5 times in 24 hours (Issue #960)'
        USING ERRCODE = '54000';
    END IF;

    NEW.requested_by := v_actor;
    NEW.requested_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF OLD.status <> 'proposed' OR NEW.status NOT IN ('confirmed', 'withdrawn')
     OR (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_set_retirements row %: only a proposal is confirmed or withdrawn, and nothing else of it changes (Issue #960)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'withdrawn' THEN
    NEW.withdrawn_by := v_actor;
    NEW.withdrawn_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM awcms_tenant_users u
     WHERE u.tenant_id = NEW.tenant_id AND u.id = v_actor
       AND u.principal_kind <> 'user'
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_set_retirements row %: a support session cannot confirm a retirement (Issue #960)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF awcms_hr_pay_rule_same_person(NEW.tenant_id, v_actor, OLD.requested_by) THEN
    RAISE EXCEPTION
      'awcms_hr_pay_rule_set_retirements row %: the person who proposed it cannot confirm it (Issue #960)', OLD.id
      USING ERRCODE = '55000';
  END IF;

  NEW.confirmed_by := v_actor;
  NEW.confirmed_at := clock_timestamp();

  RETURN NEW;
END;
$awcms_hr_pay_rule$;

CREATE TRIGGER awcms_hr_pay_rule_set_retirements_guard
  BEFORE INSERT OR UPDATE OR DELETE ON awcms_hr_pay_rule_set_retirements
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_pay_rule_set_retirements_guard();
CREATE TRIGGER awcms_hr_pay_rule_set_retirements_no_truncate
  BEFORE TRUNCATE ON awcms_hr_pay_rule_set_retirements
  FOR EACH STATEMENT EXECUTE FUNCTION awcms_hr_pay_rules_no_truncate_guard();

-- 4. Row-level security and privileges -----------------------------------------
ALTER TABLE awcms_hr_pay_calculation_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_pay_calculation_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_pay_calculation_settings_tenant_isolation
  ON awcms_hr_pay_calculation_settings
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

ALTER TABLE awcms_hr_pay_rule_set_retirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE awcms_hr_pay_rule_set_retirements FORCE ROW LEVEL SECURITY;
CREATE POLICY awcms_hr_pay_rule_set_retirements_tenant_isolation
  ON awcms_hr_pay_rule_set_retirements
  USING (tenant_id = current_setting('app.current_tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id')::uuid);

REVOKE DELETE, TRUNCATE ON awcms_hr_pay_calculation_settings FROM awcms_app;
REVOKE DELETE, TRUNCATE ON awcms_hr_pay_rule_set_retirements FROM awcms_app;
REVOKE ALL ON awcms_hr_pay_calculation_settings FROM awcms_worker;
REVOKE ALL ON awcms_hr_pay_rule_set_retirements FROM awcms_worker;
GRANT SELECT, INSERT, UPDATE ON awcms_hr_pay_calculation_settings TO awcms_app;
GRANT SELECT, INSERT, UPDATE ON awcms_hr_pay_rule_set_retirements TO awcms_app;

COMMENT ON TABLE awcms_hr_pay_calculation_settings IS
  'Issue #960 / ADR-0132: internal. What a tenant states for the calculation of a run: whether base pay counts in the gross and the taxable base, and the unit a prorated amount is rounded to. No person who is paid and no amount of pay.';
COMMENT ON TABLE awcms_hr_pay_rule_set_retirements IS
  'Issue #960 / ADR-0132: internal. The dated retirement of a pay rule set, proposed by one person and confirmed by another. No person who is paid and no amount of pay.';
COMMENT ON COLUMN awcms_hr_pay_rule_sets.counts_in_gross IS
  'Issue #960: of an earning set, whether its line counts in the gross base.';
COMMENT ON COLUMN awcms_hr_pay_rule_sets.counts_in_taxable IS
  'Issue #960: of an earning set, whether its line counts in the taxable base.';
COMMENT ON COLUMN awcms_hr_pay_rule_sets.rule_base IS
  'Issue #960: of a set that is not an earning, the base its rules are computed from.';
