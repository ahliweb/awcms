-- `hr_payroll`: a pay rule set declares the element of a run that it produces
-- (Issue #960; `docs/awcms/hr-payroll.md` section 7.3; owner decision of
-- 1 January 2027). No rate, ceiling, category or regulation is shipped here.
--
-- ## What the database enforces
--
--   * A new set names an element kind and an element code: `earning`,
--     `withholding` or `employer_contribution`. `deduction` is not accepted yet: a
--     deduction line names a published deduction type, and how a set names one is
--     not decided. `recovery` belongs to reversals.
--   * The code `base_pay` is reserved: base pay is to be written from the
--     approved compensation, not from a set (owner decision of 1 January 2027).
--   * The declaration never changes: a set is never updated (`sql/1240`).
--   * A line that names a rule version carries the kind and the code of its set.
--
-- A set created before this migration has no declaration and cannot get one. Its
-- lines are judged as before.
--
-- No route calculates a regular run yet, so nothing applies a set by itself.
-- No grant changes: the INSERT on the table (`sql/1381`) covers the new columns.

ALTER TABLE awcms_hr_pay_rule_sets
  ADD COLUMN element_kind text,
  ADD COLUMN element_code text;

-- NOT VALID: the rows that exist stay; every new row is checked.
ALTER TABLE awcms_hr_pay_rule_sets
  ADD CONSTRAINT awcms_hr_pay_rule_sets_element_check
  CHECK (element_kind IS NOT NULL AND element_code IS NOT NULL
         AND element_kind IN ('earning', 'withholding', 'employer_contribution')
         AND element_code ~ '^[a-z][a-z0-9_.-]{0,39}$'
         AND element_code <> 'base_pay')
  NOT VALID;

-- `sql/1350` unchanged apart from the last check.
CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_lines_rule_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
DECLARE
  v_version awcms_hr_pay_rule_versions%ROWTYPE;
BEGIN
  -- A reversal is not judged by the version again: what was paid must be
  -- undoable even when the version no longer passes.
  IF EXISTS (
    SELECT 1 FROM awcms_hr_payroll_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id
       AND r.kind = 'reversal'
  ) THEN
    IF NEW.rule_version_id IS DISTINCT FROM (
      SELECT o.rule_version_id FROM awcms_hr_payroll_run_lines o
       WHERE o.tenant_id = NEW.tenant_id AND o.id = NEW.reverses_line_id
    ) THEN
      RAISE EXCEPTION
        'awcms_hr_payroll_run_lines: a line of a reversal repeats the rule version of the line it negates, and a claim names none (Issue #958)'
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.rule_version_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_version
    FROM awcms_hr_pay_rule_versions v
   WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.rule_version_id
     AND v.status = 'published';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_lines: this is not a published pay rule version (Issue #958)'
      USING ERRCODE = '23514';
  END IF;

  IF v_version.content_digest IS DISTINCT FROM
     awcms_hr_pay_rule_content_digest(to_jsonb(v_version)) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_lines: the terms of pay rule version % do not match its digest (Issue #958)', v_version.id
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM awcms_hr_pay_rule_sets s
     WHERE s.tenant_id = NEW.tenant_id AND s.id = v_version.rule_set_id
       AND s.element_kind IS NOT NULL
       AND (s.element_kind, s.element_code)
           IS DISTINCT FROM (NEW.element_kind, NEW.element_code)
  ) THEN
    RAISE EXCEPTION
      'awcms_hr_payroll_run_lines: a line of pay rule version % carries the element its set declares (Issue #960)', v_version.id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$awcms_hr_payroll$;

COMMENT ON TABLE awcms_hr_pay_rule_sets IS
  'Issue #958 / #960 / ADR-0132: internal. The pay rule sets of a tenant: a code, the date that picks a version, and the element of a run line that the set produces. No person who is paid and no amount of pay.';
COMMENT ON COLUMN awcms_hr_pay_rule_sets.element_kind IS
  'Issue #960: the element kind of a run line that this set produces. Empty for a set created before sql/1490.';
COMMENT ON COLUMN awcms_hr_pay_rule_sets.element_code IS
  'Issue #960: the element code of a run line that this set produces.';
