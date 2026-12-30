-- `hr_payroll`: the totals digest of a run covers the rule version of its lines
-- (Issue #958). `sql/1350` added `rule_version_id` to a run line; the digest
-- that an approval and a finalization are held to did not include it.
--
-- A line without a rule version contributes the same content as before, so the
-- stored digest of a run calculated earlier still matches and no run has to be
-- calculated again. No line could name a version before `sql/1350`.
--
-- The function is `sql/1154` unchanged apart from that one value.

CREATE OR REPLACE FUNCTION awcms_hr_payroll_run_figures(
  p_tenant uuid, p_run uuid,
  OUT line_count integer, OUT employee_count integer,
  OUT gross_total numeric, OUT deduction_total numeric,
  OUT withholding_total numeric, OUT employer_total numeric,
  OUT recovery_total numeric, OUT claim_total numeric,
  OUT net_total numeric, OUT totals_digest text
)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $awcms_hr_payroll$
BEGIN
  SELECT count(*)::integer,
         count(DISTINCT c.employment_id)::integer,
         COALESCE(sum(c.amount) FILTER (WHERE c.element_kind = 'earning'), 0),
         COALESCE(sum(c.amount) FILTER (WHERE c.element_kind = 'deduction'), 0),
         COALESCE(sum(c.amount) FILTER (WHERE c.element_kind = 'withholding'), 0),
         COALESCE(sum(c.amount)
           FILTER (WHERE c.element_kind = 'employer_contribution'), 0),
         COALESCE(sum(c.amount)
           FILTER (WHERE c.element_kind = 'recovery' AND NOT c.is_claim), 0),
         COALESCE(sum(c.amount) FILTER (WHERE c.is_claim), 0),
         encode(sha256(convert_to(
           COALESCE(string_agg(c.content, chr(10) ORDER BY c.content COLLATE "C"), ''),
           'UTF8')), 'hex')
    INTO line_count, employee_count, gross_total, deduction_total,
         withholding_total, employer_total, recovery_total, claim_total, totals_digest
    FROM (
      SELECT l.employment_id, l.element_kind, l.amount,
             (l.element_kind = 'recovery' AND l.recovers_line_id IS NULL
              AND l.reverses_line_id IS NULL) AS is_claim,
             jsonb_build_array(
               l.id, l.employment_id, l.element_kind, l.element_code, l.amount::text,
               l.basis, l.worked_minutes, l.units::text, l.deduction_type_id,
               l.evidence_ref, l.compensation_id, l.reverses_line_id,
               l.recovers_line_id, l.recovery_remaining::text
             )::text
             -- Appended only when there is one, so the content of a line
             -- without a rule version is what it was before this column.
             || COALESCE(' ' || l.rule_version_id::text, '') AS content
        FROM awcms_hr_payroll_run_lines l
       WHERE l.tenant_id = p_tenant AND l.run_id = p_run
         AND l.removed_at IS NULL
    ) c;

  net_total := gross_total - deduction_total - withholding_total + recovery_total;
END;
$awcms_hr_payroll$;
