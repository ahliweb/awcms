/**
 * The reads of the approver screen for waiting commission steps (Issue #2494,
 * ADR-0203). For showing only: they take no lock and decide nothing. The decide
 * route and the database remain the authority. No amount and no free text.
 *
 * `officeIds` is `coveredOfficeIds(...)`: `null` is no limit, `[]` covers
 * nothing.
 */
import {
  INTAKE_LIVE_WARNING_ROWS,
  INTAKE_MAX_LIVE_PER_TENANT
} from "../domain/hr-commission-intake";
import { employmentsOfOffices } from "./office-employments";

export type HoldPerson = {
  employmentId: string;
  profileId: string;
  employeeNo: string;
  /** The viewer's own commission, by login or by person. */
  own: boolean;
  /** In an office where the viewer holds the approve permission. */
  decidable: boolean;
};

/** Who each employment of a page of holds is, for the viewer. */
export async function describeHoldPeople(
  tx: Bun.SQL,
  tenantId: string,
  employmentIds: readonly string[],
  viewerTenantUserId: string,
  approveOfficeIds: readonly string[] | null
): Promise<ReadonlyMap<string, HoldPerson>> {
  if (employmentIds.length === 0) return new Map();

  const rows = (await tx`
    SELECT e.id, e.profile_id, e.employee_no,
           (e.tenant_user_id IS NOT DISTINCT FROM ${viewerTenantUserId}::uuid
            OR e.profile_id IS NOT DISTINCT FROM (
                 SELECT i.profile_id
                 FROM awcms_tenant_users tu
                 JOIN awcms_identities i
                   ON i.tenant_id = tu.tenant_id AND i.id = tu.identity_id
                 WHERE tu.tenant_id = ${tenantId}
                   AND tu.id = ${viewerTenantUserId}::uuid)) AS own,
           ${
             approveOfficeIds
               ? tx`e.id IN (${employmentsOfOffices(tx, tenantId, approveOfficeIds)})`
               : tx`true`
           } AS decidable
    FROM awcms_hr_employments e
    WHERE e.tenant_id = ${tenantId}
      AND e.id = ANY(${tx.array([...new Set(employmentIds)], "uuid")}::uuid[])
  `) as {
    id: string;
    profile_id: string;
    employee_no: string;
    own: boolean;
    decidable: boolean;
  }[];

  return new Map(
    rows.map((row) => [
      row.id,
      {
        employmentId: row.id,
        profileId: row.profile_id,
        employeeNo: row.employee_no,
        own: row.own,
        decidable: row.decidable
      }
    ])
  );
}

/** No published version of the rule of intake row `i` covers its date. */
function noRuleCovers(tx: Bun.SQL) {
  return tx`NOT EXISTS (
    SELECT 1 FROM awcms_hr_commission_rules r
    WHERE r.tenant_id = i.tenant_id AND r.rule_key = i.rule_key
      AND r.status = 'published'
      AND r.effective_from <= i.occurred_on
      AND (r.effective_to IS NULL OR i.occurred_on < r.effective_to)
  )`;
}

/**
 * The queued requests that wait and would be refused (`no_effective_rule`) when
 * they are looked at again, because no published rule version covers their date
 * any more. `ruleKey` `null` is every rule.
 */
export async function countWaitingWithoutRule(
  tx: Bun.SQL,
  tenantId: string,
  officeIds: readonly string[] | null,
  ruleKey: string | null = null
): Promise<number> {
  const rows = (await tx`
    SELECT count(*)::int AS total
    FROM awcms_hr_commission_intents i
    WHERE i.tenant_id = ${tenantId} AND i.status IN ('pending', 'posting')
      AND i.waiting_reason IS NOT NULL AND i.kind = 'accrue'
      AND (${ruleKey}::text IS NULL OR i.rule_key = ${ruleKey}::text)
      AND ${
        officeIds
          ? tx`i.employment_id IN (${employmentsOfOffices(tx, tenantId, officeIds)})`
          : tx`true`
      }
      AND ${noRuleCovers(tx)}
  `) as { total: number }[];

  return Number(rows[0]?.total ?? 0);
}

/** Which of `holdIds` wait with a queued request that no published rule covers. */
export async function holdsWithoutRule(
  tx: Bun.SQL,
  tenantId: string,
  officeIds: readonly string[] | null,
  holdIds: readonly string[]
): Promise<ReadonlySet<string>> {
  if (holdIds.length === 0) return new Set();

  const rows = (await tx`
    SELECT h.id
    FROM awcms_hr_commission_restriction_holds h
    JOIN awcms_hr_commission_intents i
      ON i.tenant_id = h.tenant_id AND i.employment_id = h.employment_id
     AND i.source_type = h.source_type AND i.source_ref = h.source_ref
     AND i.source_line = h.source_line
    WHERE h.tenant_id = ${tenantId}
      AND h.id = ANY(${tx.array([...holdIds], "uuid")}::uuid[])
      AND ${
        officeIds
          ? tx`h.employment_id IN (${employmentsOfOffices(tx, tenantId, officeIds)})`
          : tx`true`
      }
      AND h.step = 'post' AND i.status IN ('pending', 'posting')
      AND i.waiting_reason IS NOT NULL AND i.kind = 'accrue'
      AND ${noRuleCovers(tx)}
  `) as { id: string }[];

  return new Set(rows.map((row) => row.id));
}

export type IntakeQueueNearCap = {
  live: number;
  waiting: number;
  cap: number;
};

/**
 * The live rows of the whole tenant, when they are close to the cap of the queue
 * and some of them wait; else `null`. The cap holds per tenant, so the count is
 * not limited to offices: show the numbers to tenant-wide readers only.
 */
export async function intakeQueueNearCap(
  tx: Bun.SQL,
  tenantId: string,
  warnFrom: number = INTAKE_LIVE_WARNING_ROWS
): Promise<IntakeQueueNearCap | null> {
  const rows = (await tx`
    SELECT count(*)::int AS live,
           count(*) FILTER (WHERE waiting_reason IS NOT NULL)::int AS waiting
    FROM (
      SELECT waiting_reason
      FROM awcms_hr_commission_intents
      WHERE tenant_id = ${tenantId} AND status IN ('pending', 'posting')
      LIMIT ${INTAKE_MAX_LIVE_PER_TENANT}
    ) AS bounded
  `) as { live: number; waiting: number }[];
  const live = Number(rows[0]?.live ?? 0);
  const waiting = Number(rows[0]?.waiting ?? 0);

  return waiting > 0 && live >= warnFrom
    ? { live, waiting, cap: INTAKE_MAX_LIVE_PER_TENANT }
    : null;
}
