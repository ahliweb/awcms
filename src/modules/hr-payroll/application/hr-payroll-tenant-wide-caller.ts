/**
 * Refuses a caller who is confined to a business scope, on every payroll route
 * (Issue #957, finding PS-06). A person with payroll access for one office must not
 * read the pay of every office, nor change what holds for the whole tenant, such as
 * the segregation of duties. No payroll route filters by office yet, so it is all or
 * nothing. `tests/hr-payroll-module-contract.test.ts` holds every handler to it.
 *
 * Confined has the meaning it has in the other modules (ADR-0080, ADR-0183): an
 * own scope assignment that has not ended, or the permission not held through a
 * tenant-wide grant. Asked after the permission and before anything the request
 * named, so the answer says nothing about what exists. The second question to the
 * chokepoint is there for its decision-log row, which names the reason.
 */
import { fail } from "../../_shared/api-response";
import { authorizeInTransaction } from "../../identity-access/application/access-guard";
import { holdsTenantWidePermissionKey } from "../../identity-access/application/auth-context";
import { queryCallerScopeConfined } from "../../identity-access/application/business-scope-confinement";
import type { AccessRequest } from "../../identity-access/domain/access-control";
import { officeScopeHierarchyPortAdapter } from "../../tenant-admin/application/office-scope-hierarchy-port-adapter";

export async function refuseScopeConfinedCaller(
  tx: Bun.SQL,
  caller: {
    tenantId: string;
    tenantUserId: string;
    tokenHash: string;
    now: Date;
  },
  guard: Pick<AccessRequest, "moduleKey" | "activityCode" | "action">
): Promise<Response | null> {
  const { tenantId, tenantUserId, tokenHash, now } = caller;
  const tenantWide =
    !(await queryCallerScopeConfined(tx, tenantId, tenantUserId, now)) &&
    (await holdsTenantWidePermissionKey(
      tx,
      tenantId,
      tenantUserId,
      `${guard.moduleKey}.${guard.activityCode}.${guard.action}`
    ));

  if (tenantWide) return null;

  await authorizeInTransaction(
    tx,
    tenantId,
    tokenHash,
    now,
    {
      ...guard,
      resourceType: "payroll",
      resourceAttributes: {
        requiredScopeType: "tenant",
        requiredScopeId: tenantId,
        requiredScopeRelations: ["exact", "descendant"]
      }
    },
    { hierarchyPort: officeScopeHierarchyPortAdapter }
  );

  return fail(
    403,
    "SCOPE_CONFINED",
    "Payroll is open to tenant-wide holders of the permission only."
  );
}
