/**
 * Commission follows the office of the caller.
 *
 * A TENANT-WIDE caller (no own business-scope assignment that has not ended, AND
 * the route's key held through a tenant-wide grant: the test of ADR-0181 and of
 * payroll) is unchanged. Anyone else is LIMITED to the offices they hold and the
 * ones below them, never the ones above:
 *
 * | what                                   | limited caller                         |
 * | -------------------------------------- | -------------------------------------- |
 * | an accrual or intake request, in lists | only of employments in those offices   |
 * | one accrual, one employment, by id     | another office is the 404 of a missing |
 * | a rule, the intake switch              | read; a change is `403 SCOPE_CONFINED` |
 *
 * The office of an accrual is the office of its employment TODAY: the terms row
 * that contains today, not the open row, which can start in the future. After a
 * transfer the new office sees the whole history and the old one sees none; one
 * person's commission is never split. An employment of no office is for
 * tenant-wide callers only, and an office that is closed or deleted covers
 * nothing. "Today" is the date of the database.
 *
 * ## Where the offices come from
 *
 * The route's own check has already allowed the action (permission, ABAC deny,
 * MFA). What is left is which offices, and that is read ONCE from the same facts
 * the chokepoint decides a required scope on (`resolveBusinessScopeFacts`): a few
 * statements for each office held, instead of one decision for each office over all
 * of them. So a list needs no upper limit on their number. One accrual is also put
 * to the chokepoint itself, which writes the decision log. There is no switch that
 * turns this off.
 *
 * Every refusal comes before the idempotent runner: a repeated key of a caller
 * whose office has changed since gets the refusal and not the stored success.
 */
import { resolveClientIp } from "../../../lib/security/rate-limit";
import { fail } from "../../_shared/api-response";
import type {
  CommissionSubjectScope,
  CommissionSubjectScopeCaller
} from "../../_shared/ports/commission-subject-scope-port";
import type { TenantRouteHandlerContext } from "../../_shared/tenant-route";
import { normalizeUuidText } from "../../_shared/uuid-text";
import { authorizeInTransaction } from "../../identity-access/application/access-guard";
import { holdsTenantWidePermissionKey } from "../../identity-access/application/auth-context";
import { queryCallerScopeConfined } from "../../identity-access/application/business-scope-confinement";
import { resolveBusinessScopeFacts } from "../../identity-access/application/business-scope-facts";
import {
  scopeFactQualifies,
  type AccessRequest
} from "../../identity-access/domain/access-control";
import {
  OFFICE_SCOPE_TYPE,
  officeScopeHierarchyPortAdapter
} from "../../tenant-admin/application/office-scope-hierarchy-port-adapter";
import { employmentOfAccrual } from "./hr-commission-accrual-ledger";
import { employmentsOfOffices, officeOfEmployment } from "./office-employments";

export type CommissionGuard = Pick<
  AccessRequest,
  "moduleKey" | "activityCode" | "action"
>;

export type CommissionCaller = CommissionSubjectScopeCaller;

/** The caller of a route handler. */
export function commissionCaller(
  context: Pick<
    TenantRouteHandlerContext<unknown>,
    | "tx"
    | "tenantId"
    | "tokenHash"
    | "auth"
    | "now"
    | "request"
    | "clientAddress"
  >
): CommissionCaller {
  return {
    tx: context.tx,
    tenantId: context.tenantId,
    tenantUserId: context.auth.context.tenantUserId,
    tokenHash: context.tokenHash,
    now: context.now,
    clientIp: resolveClientIp(context.request, context.clientAddress)
  };
}

function guardKey(guard: CommissionGuard): string {
  return `${guard.moduleKey}.${guard.activityCode}.${guard.action}`;
}

/** Asks the chokepoint for one office, or for the whole tenant (`null`), which a limited caller never holds. */
async function decide(
  caller: CommissionCaller,
  guard: CommissionGuard,
  officeId: string | null
): Promise<boolean> {
  const { tx, tenantId, tokenHash, now, clientIp } = caller;
  const result = await authorizeInTransaction(
    tx,
    tenantId,
    tokenHash,
    now,
    {
      ...guard,
      resourceType: "hr_commission",
      resourceAttributes: {
        requiredScopeType: officeId === null ? "tenant" : OFFICE_SCOPE_TYPE,
        requiredScopeId: officeId ?? tenantId,
        requiredScopeRelations: ["exact", "descendant"]
      }
    },
    { hierarchyPort: officeScopeHierarchyPortAdapter, clientIp }
  );

  return result.allowed;
}

/** The offices a LIMITED caller holds for this permission, with the ones below; `null` for a tenant-wide caller. */
async function officesHeld(
  caller: CommissionCaller,
  guard: CommissionGuard
): Promise<Set<string> | null> {
  const { tx, tenantId, tenantUserId, now } = caller;
  const key = guardKey(guard);

  if (
    !(await queryCallerScopeConfined(tx, tenantId, tenantUserId, now)) &&
    (await holdsTenantWidePermissionKey(tx, tenantId, tenantUserId, key))
  ) {
    return null;
  }

  const facts = await resolveBusinessScopeFacts(
    tx,
    tenantId,
    tenantUserId,
    now,
    officeScopeHierarchyPortAdapter
  );
  const offices = new Set<string>();

  for (const fact of facts) {
    // `resolved` is false for an office that is closed or gone.
    if (!fact.resolved || !scopeFactQualifies(fact, key)) continue;

    for (const scope of [fact, ...fact.descendantScopes]) {
      if (scope.scopeType === OFFICE_SCOPE_TYPE) {
        offices.add(normalizeUuidText(scope.scopeId));
      }
    }
  }

  return offices;
}

/**
 * The offices a list has to be limited to, or `null` for a tenant-wide caller.
 * `[]` covers nothing: the list is empty, and the refusal is in the decision log.
 */
export async function coveredOfficeIds(
  caller: CommissionCaller,
  guard: CommissionGuard
): Promise<string[] | null> {
  const offices = await officesHeld(caller, guard);

  if (offices?.size === 0) await decide(caller, guard, null);

  return offices && [...offices];
}

async function employmentCovered(
  caller: CommissionCaller,
  guard: CommissionGuard,
  employmentId: () => Promise<string | null>
): Promise<boolean> {
  const offices = await officesHeld(caller, guard);

  if (offices === null) return true;

  const id = await employmentId();
  const office =
    id === null
      ? null
      : await officeOfEmployment(caller.tx, caller.tenantId, id);
  // Always asked, so a missing one and a refused one take the same steps.
  const allowed = await decide(caller, guard, office);

  return allowed && office !== null && offices.has(office);
}

/** `null` to go on, else the 404 of an accrual that does not exist. */
export async function refuseUnlessAccrualCovered(
  caller: CommissionCaller,
  guard: CommissionGuard,
  accrualId: string
): Promise<Response | null> {
  const covered = await employmentCovered(caller, guard, () =>
    employmentOfAccrual(caller.tx, caller.tenantId, accrualId)
  );

  return covered
    ? null
    : fail(404, "RESOURCE_NOT_FOUND", "Commission accrual not found.");
}

/** `null` to go on, else the 404 of an employment that does not exist. */
export async function refuseUnlessEmploymentCovered(
  caller: CommissionCaller,
  guard: CommissionGuard,
  employmentId: string
): Promise<Response | null> {
  return (await employmentCovered(caller, guard, async () => employmentId))
    ? null
    : fail(404, "EMPLOYMENT_NOT_FOUND", "Employment not found.");
}

/** `null` to go on, else the 403 for what holds for every office: a rule, the intake switch. */
export async function refuseUnlessTenantWide(
  caller: CommissionCaller,
  guard: CommissionGuard
): Promise<Response | null> {
  if ((await officesHeld(caller, guard)) === null) return null;

  await decide(caller, guard, null);

  return fail(
    403,
    "SCOPE_CONFINED",
    "This changes commission for every office; it is open to tenant-wide holders of the permission only."
  );
}

/**
 * Whether the commission of this person may leave in a subject export: every
 * employment of the person is in a covered office today. All or nothing, because
 * a part of the rows would look like a complete answer.
 */
export const commissionOfPersonCovered: CommissionSubjectScope = async (
  caller,
  guard,
  profileId
) => {
  // A plain triple in the port; the consumer passes one of its typed guards.
  const offices = await officesHeld(caller, guard as CommissionGuard);

  if (offices === null) return true;
  if (offices.size === 0 || profileId === null) return false;

  const { tx, tenantId } = caller;
  const rows = (await tx`
    SELECT e.id IN (${employmentsOfOffices(tx, tenantId, [...offices])}) AS covered
    FROM awcms_hr_employments e
    WHERE e.tenant_id = ${tenantId} AND e.profile_id = ${profileId}
  `) as { covered: boolean }[];

  return rows.length > 0 && rows.every((row) => row.covered);
};
