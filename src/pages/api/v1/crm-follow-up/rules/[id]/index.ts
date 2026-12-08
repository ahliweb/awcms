import { ok } from "../../../../../../modules/_shared/api-response";
import { createCrmLeadScopePort } from "../../../../../../modules/crm-leads/application/crm-lead-scope-port-adapter";
import { refuseUnlessRuleVisible } from "../../../../../../modules/crm-follow-up/application/follow-up-scope";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { fetchRuleWithRevisions } from "../../../../../../modules/crm-follow-up/application/rule-directory";
import {
  asUuid,
  badId,
  disabledResponse,
  notFound
} from "../../../../../../modules/crm-follow-up/application/route-support";
import { CRM_FOLLOW_UP_GUARDS } from "../../../../../../modules/crm-follow-up/domain/crm-follow-up-constants";

/**
 * `GET /api/v1/crm-follow-up/rules/{id}` (Issue #1165) — one rule with every
 * immutable revision, newest first (at most 200).
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_FOLLOW_UP_GUARDS.readRules,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    // ADR-0183 section 4: decide BEFORE reading; a missing rule, a tenant-wide
    // rule and another brand's rule answer a confined caller alike.
    const port = createCrmLeadScopePort(context);
    const refusedScope = await refuseUnlessRuleVisible(
      port,
      CRM_FOLLOW_UP_GUARDS.readRules,
      context.tx,
      context.tenantId,
      id
    );

    if (refusedScope) return refusedScope;

    const found = await fetchRuleWithRevisions(
      context.tx,
      context.tenantId,
      id,
      // A confined caller: each revision's own filter is decided (the capped
      // covered set of a list would hide a covered pipeline beyond the cap).
      (await port.confined(CRM_FOLLOW_UP_GUARDS.readRules))
        ? (pipelineId) =>
            port.pipelineVisible(CRM_FOLLOW_UP_GUARDS.readRules, pipelineId)
        : null
    );

    return found ? ok(found) : notFound("Rule");
  }
});
