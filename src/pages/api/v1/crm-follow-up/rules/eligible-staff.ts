import { fail, ok } from "../../../../../modules/_shared/api-response";
import { createCrmLeadScopePort } from "../../../../../modules/crm-leads/application/crm-lead-scope-port-adapter";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { disabledResponse } from "../../../../../modules/crm-follow-up/application/route-support";
import { isUuid } from "../../../../../modules/crm-follow-up/domain/crm-follow-up-validation";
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
export const GET = defineTenantRoute<{
  query: EligibleStaffQuery;
  pipelineId: string | null;
}>({
  workClass: "interactive",
  prepare: ({ url }) => {
    // `pipelineId` (ADR-0183) is this route's own parameter: it is taken out
    // before the shared validator, which refuses every parameter it does not
    // know, and validated here as a UUID (a blank value is "none").
    const params = new URLSearchParams(url.searchParams);
    const named = params.get("pipelineId");

    params.delete("pipelineId");

    const query = validateEligibleStaffQuery(params);

    if (!query.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Query is invalid.",
        {},
        query.errors
      );
    }

    if (named !== null && named !== "" && !isUuid(named)) {
      return fail(400, "VALIDATION_ERROR", "Query is invalid.", {}, [
        { field: "pipelineId", message: "pipelineId must be a UUID." }
      ]);
    }

    return {
      query: query.value,
      pipelineId: named === null || named === "" ? null : named.toLowerCase()
    };
  },
  authorize: CRM_FOLLOW_UP_GUARDS.configureRules,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    // ADR-0183 section 2: naming a pipeline narrows the picker to the people
    // who could own that pipeline's work (the ADR-0181 section 4 rule). A
    // confined caller naming a pipeline it does not cover gets an empty list,
    // the same answer as a pipeline nobody is eligible for. Without a pipeline
    // the picker is the tenant-wide one, as before.
    const named = context.prepared.pipelineId;
    let scope: { type: string; id: string } | null = null;

    if (named !== null) {
      const port = createCrmLeadScopePort(context);

      if (
        !(await port.pipelineVisible(
          CRM_FOLLOW_UP_GUARDS.configureRules,
          named
        ))
      ) {
        return ok({ items: [], nextCursor: null });
      }

      scope = await port.eligibilityScope(named);
    }

    return ok(
      await listEligibleStaff(
        context.tx,
        context.tenantId,
        { permissionKey: WORKER_PERMISSION_KEY, scope },
        context.prepared.query,
        context.now,
        officeScopeHierarchyPortAdapter
      )
    );
  }
});
