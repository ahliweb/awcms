-- `hr_payroll`: a run line records the pay rule version it used (Issue #958,
-- PS-07; `docs/awcms/hr-payroll.md` sections 7.2 and 7.3). No rate, ceiling,
-- category or regulation is shipped here either.
--
-- ## What the database enforces
--
--   * Publishing a version writes `content_digest`, a SHA-256 over its terms. A
--     caller cannot supply it, and a draft has none.
--   * A line that names a rule version names a PUBLISHED one of the same tenant,
--     whose terms still match its digest. The digest shows an edit that left it
--     behind; it is no defense against someone who can rewrite both.
--   * A line of a reversal repeats the rule version of the line it negates, and
--     is written whatever became of that version. A claim names none.
--   * A line is never edited (`sql/1154`), so the recorded id stays, and a
--     published version never changes (`sql/1240`): a later rule cannot change
--     what a finalized run was calculated with.
--
-- The column is optional: not every line comes from a rule. Which lines must
-- have one, and which date selected the version, arrive with the calculation.
-- `awcms_app` still only reads lines and versions.

-- 1. The digest of a version ---------------------------------------------------
ALTER TABLE awcms_hr_pay_rule_versions
  ADD COLUMN content_digest text;

-- NOT VALID: the application cannot write versions yet, but a version an
-- operator published by hand is immutable and could not be filled in. It has no
-- digest, so no line may name it: publish a new version instead.
ALTER TABLE awcms_hr_pay_rule_versions
  ADD CONSTRAINT awcms_hr_pay_rule_versions_content_digest_check
  CHECK ((status = 'published') = (content_digest IS NOT NULL)
         AND (content_digest IS NULL OR content_digest ~ '^[0-9a-f]{64}$'))
  NOT VALID;

-- The terms, named one by one: a column added later must not change the digest
-- of versions already published. `p_version` is `to_jsonb` of the row, whose
-- dates are ISO 8601 whatever the session settings are.
CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_content_digest(p_version jsonb)
RETURNS text
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
BEGIN
  RETURN encode(sha256(convert_to(
    jsonb_build_array(
      p_version -> 'tenant_id', p_version -> 'rule_set_id', p_version -> 'id',
      p_version -> 'version', p_version -> 'calculation_kind',
      p_version -> 'parameters',
      p_version -> 'base_rounding_mode', p_version -> 'base_rounding_unit',
      p_version -> 'result_rounding_mode', p_version -> 'result_rounding_unit',
      p_version -> 'effective_from', p_version -> 'effective_to',
      p_version -> 'transition_note', p_version -> 'citation'
    )::text, 'UTF8')), 'hex');
END;
$awcms_hr_pay_rule$;

-- Named to run AFTER `awcms_hr_pay_rule_versions_guard` (triggers fire by
-- name), which refuses a publication that changes anything but the status.
CREATE OR REPLACE FUNCTION awcms_hr_pay_rule_versions_seal()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_pay_rule$
BEGIN
  -- At the publication only: a published row is never sealed again.
  IF OLD.status = 'draft' AND NEW.status = 'published' THEN
    NEW.content_digest := awcms_hr_pay_rule_content_digest(to_jsonb(NEW));
  END IF;

  RETURN NEW;
END;
$awcms_hr_pay_rule$;

CREATE TRIGGER awcms_hr_pay_rule_versions_seal
  BEFORE UPDATE ON awcms_hr_pay_rule_versions
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_pay_rule_versions_seal();

-- 2. The version a line used ---------------------------------------------------
ALTER TABLE awcms_hr_payroll_run_lines
  ADD COLUMN rule_version_id uuid;

ALTER TABLE awcms_hr_payroll_run_lines
  ADD CONSTRAINT awcms_hr_payroll_run_lines_rule_version_fkey
  FOREIGN KEY (tenant_id, rule_version_id)
  REFERENCES awcms_hr_pay_rule_versions (tenant_id, id);

CREATE INDEX IF NOT EXISTS awcms_hr_payroll_run_lines_rule_version_idx
  ON awcms_hr_payroll_run_lines (tenant_id, rule_version_id)
  WHERE rule_version_id IS NOT NULL;

-- Named to run AFTER `awcms_hr_payroll_run_lines_guard`, which names the actor,
-- locks the run and refuses a line of a closed run.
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

  RETURN NEW;
END;
$awcms_hr_payroll$;

CREATE TRIGGER awcms_hr_payroll_run_lines_rule_guard
  BEFORE INSERT ON awcms_hr_payroll_run_lines
  FOR EACH ROW EXECUTE FUNCTION awcms_hr_payroll_run_lines_rule_guard();

COMMENT ON COLUMN awcms_hr_payroll_run_lines.rule_version_id IS
  'Issue #958: the published pay rule version the amount came from, if it came from one.';
COMMENT ON COLUMN awcms_hr_pay_rule_versions.content_digest IS
  'Issue #958: SHA-256 over the terms, written at publication and checked when a run line names the version.';
