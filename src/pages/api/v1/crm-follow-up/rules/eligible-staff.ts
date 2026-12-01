import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { disabledResponse } from "../../../../../modules/crm-follow-up/application/route-support";
import {
  CRM_FOLLOW_UP_GUARDS,
  TASKS_ACTIVITY_CODE,
  CRM_FOLLOW_UP_MODULE_KEY
} from "../../../../../modules/crm-follow-up/domain/crm-follow-up-constants";
import {
  listEligibleStaff,
  validateEligibleStaffQuery,
  type EligibleStaffQuery
} from "../../../../../modules/identity-access/application/eligible-staff-directory";
import { officeScopeHierarchyPortAdapter } from "../../../../../modules/tenant-admin/application/office-scope-hierarchy-port-adapter";

/** The permission a person must hold, tenant-wide, to be handed a follow-up task. */
const WORKER_PERMISSION_KEY = `${CRM_FOLLOW_UP_MODULE_KEY}.${TASKS_ACTIVITY_CODE}.update`;

/**
 * `GET /api/v1/crm-follow-up/rules/eligible-staff` — the staff the rule editor
 * may offer as the fixed assignee or the escalation recipient (Issue #1486).
 *
 * Requires `crm_follow_up.rules.configure` (the people who author rules; a
 * reader cannot list staff). The list is the SET form of "may be handed work":
 * an active person holding `tasks.update` on a tenant-wide grant and NOT
 * confined to a business scope (a rule is tenant-wide work, and a confined
 * person is never offered unscoped work). An ineligible colleague is absent,
 * exactly like one who does not exist, so it is never a staff directory.
 * Keyset-paginated, display name + id only. The rule write re-checks that a
 * named user is an active user of the tenant (`422 USER_NOT_FOUND`).
 */
export const GET = defineTenantRoute<EligibleStaffQuery>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const query = validateEligibleStaffQuery(url.searchParams);

    return query.valid
      ? query.value
      : fail(400, "VALIDATION_ERROR", "Query is invalid.", {}, query.errors);
  },
  authorize: CRM_FOLLOW_UP_GUARDS.configureRules,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    return ok(
      await listEligibleStaff(
        context.tx,
        context.tenantId,
        { permissionKey: WORKER_PERMISSION_KEY, scope: null },
        context.prepared,
        context.now,
        officeScopeHierarchyPortAdapter
      )
    );
  }
});
