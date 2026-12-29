/**
 * The office of an employment TODAY: the terms row that contains today, not the
 * open row, which can start in the future (`commission-scope.ts`).
 */

/**
 * The employments that belong to one of `officeIds` today, as a subquery for
 * `employment_id IN (...)`. In the query, before its LIMIT, so neither the size of
 * a page nor its cursor tells anything about another office.
 */
export function employmentsOfOffices(
  tx: Bun.SQL,
  tenantId: string,
  officeIds: readonly string[]
) {
  return tx`
    SELECT t.employment_id FROM awcms_hr_employment_terms t
    WHERE t.tenant_id = ${tenantId}
      AND t.office_id = ANY(${tx.array([...officeIds], "uuid")}::uuid[])
      AND t.effective_from <= current_date
      AND (t.effective_to IS NULL OR t.effective_to > current_date)
  `;
}

/**
 * The office of an employment today. Locks the employment until the transaction
 * ends: a change of terms takes the same row `FOR UPDATE`, so the office cannot
 * change between this answer and the commit. A statement of its own reads the
 * terms, so after a wait it sees what the other transaction wrote.
 */
export async function officeOfEmployment(
  tx: Bun.SQL,
  tenantId: string,
  employmentId: string
): Promise<string | null> {
  await tx`
    SELECT 1 FROM awcms_hr_employments
    WHERE tenant_id = ${tenantId} AND id = ${employmentId}
    FOR SHARE
  `;
  const rows = (await tx`
    SELECT office_id::text AS office_id FROM awcms_hr_employment_terms
    WHERE tenant_id = ${tenantId} AND employment_id = ${employmentId}
      AND effective_from <= current_date
      AND (effective_to IS NULL OR effective_to > current_date)
  `) as { office_id: string | null }[];

  return rows[0]?.office_id ?? null;
}
