/**
 * The `CrmLeadScopePort` adapter (Issue #1813, ADR-0183 section 3): a thin seam
 * over `lead-scope.ts`, the ONE implementation of business-scope confinement of
 * leads (ADR-0181). It adds no rule of its own; see the port file for the
 * contract.
 */
import type {
  CrmLeadScopePort,
  CrmLeadScopeGuard
} from "../../_shared/ports/crm-lead-scope-port";
import {
  audienceFor,
  coveredPipelineIds,
  leadScopeActorFor,
  leadVisible,
  pipelineEligibilityScope,
  pipelineVisible,
  refuseUnlessTenantWide,
  stampedTargetVisible,
  type LeadScopeGuard,
  type RouteActorContext
} from "./lead-scope";

/**
 * The port's guard is a plain triple (neutral ground imports no access types).
 * It is always one of the consumer's own typed route guards, which the
 * chokepoint then validates against the permission catalogue.
 */
const asGuard = (guard: CrmLeadScopeGuard): LeadScopeGuard =>
  guard as LeadScopeGuard;

/**
 * The port of ONE request: the same actor (and memo) as the lead routes of that
 * request would use, so a screen can never be more generous than its endpoint.
 */
export function createCrmLeadScopePort(
  context: RouteActorContext
): CrmLeadScopePort {
  const actor = leadScopeActorFor(context);

  return {
    tenantWideOnly: async (guard) =>
      (await refuseUnlessTenantWide(actor, asGuard(guard))) === null,
    confined: async (guard) =>
      (await audienceFor(actor, asGuard(guard))) === "confined",
    coveredPipelineIds: (guard, requested = null) =>
      coveredPipelineIds(actor, asGuard(guard), requested),
    targetVisible: (guard, target) =>
      stampedTargetVisible(actor, asGuard(guard), target),
    leadVisible: (guard, leadId) => leadVisible(actor, asGuard(guard), leadId),
    pipelineVisible: (guard, pipelineId) =>
      pipelineVisible(actor, asGuard(guard), pipelineId),
    eligibilityScope: (pipelineId) =>
      pipelineEligibilityScope(actor, pipelineId)
  };
}
