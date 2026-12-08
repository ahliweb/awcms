/**
 * Business-scope confinement of CRM follow-up (Issue #1813, ADR-0183): who may
 * reach which task, stop signal and rule.
 *
 * A task or stop signal has no scope of its own: its scope IS the scope of its
 * LEAD'S pipeline, stamped on the row by the database (`sql/750`). A rule's
 * scope is the pipeline filter of its CURRENT revision (null = any pipeline,
 * which only a tenant-wide caller may touch). The decision itself is NOT made
 * here: it is asked of `CrmLeadScopePort`, whose adapter is the one
 * implementation of lead confinement (`crm-leads/application/lead-scope.ts`,
 * ADR-0181), so `exact`/`descendant` coverage, the memo, the cap, the
 * chokepoint, the decision log and the rollback switch (`CRM_LEADS_SCOPE_ENFORCED`)
 * are the leads' own and this module owns no second copy. This file only
 * decides WHERE to ask and WHAT to answer.
 *
 * ## Uniform refusal
 *
 * A task, rule or lead that does not exist, is outside the caller's scope, has
 * an unknown pipeline, or belongs to a tenant-wide pipeline answers the SAME
 * `404` (`notFound`), after the same lookup-then-decide sequence. `403` is never
 * used for scope. Every mutation decides BEFORE its idempotent runner
 * (`crm-follow-up:scope:check` enforces the order), so a replayed
 * `Idempotency-Key` of a caller whose scope was removed gets the `404`, not the
 * stored success; and `expectedVersion` conflicts are answered only after the
 * decision, so a version error is never an existence signal either.
 */
import type {
  CrmLeadScopeGuard,
  CrmLeadScopePort
} from "../../_shared/ports/crm-lead-scope-port";
import { fail } from "../../_shared/api-response";
import {
  isEligibleStaffMember,
  type EligibleStaffScope
} from "../../identity-access/application/eligible-staff-directory";
import { officeScopeHierarchyPortAdapter } from "../../tenant-admin/application/office-scope-hierarchy-port-adapter";
import {
  CRM_FOLLOW_UP_MODULE_KEY,
  TASKS_ACTIVITY_CODE
} from "../domain/crm-follow-up-constants";
import type { RuleDefinition } from "../domain/rule-definition";
import { fetchRulePipelineRef } from "./rule-directory";
import { notFound } from "./route-support";
import { fetchTaskPipelineRef } from "./task-directory";

type Sql = Bun.SQL;

/** `crm_follow_up.tasks.update`: what a person must hold to be a task's assignee. */
const ASSIGNEE_PERMISSION_KEY = `${CRM_FOLLOW_UP_MODULE_KEY}.${TASKS_ACTIVITY_CODE}.update`;

/** The uniform refusal of a task-addressed route: `null` to go on, else the `404` a missing task gets. */
export async function refuseUnlessTaskVisible(
  port: CrmLeadScopePort,
  guard: CrmLeadScopeGuard,
  tx: Sql,
  tenantId: string,
  taskId: string
): Promise<Response | null> {
  const target = await fetchTaskPipelineRef(tx, tenantId, taskId);

  return (await port.targetVisible(guard, target)) ? null : notFound("Task");
}

/** The uniform refusal of a rule-addressed route: `null` to go on, else the `404` a missing rule gets. */
export async function refuseUnlessRuleVisible(
  port: CrmLeadScopePort,
  guard: CrmLeadScopeGuard,
  tx: Sql,
  tenantId: string,
  ruleId: string
): Promise<Response | null> {
  const target = await fetchRulePipelineRef(tx, tenantId, ruleId);

  return (await port.targetVisible(guard, target)) ? null : notFound("Rule");
}

/**
 * The uniform refusal of a LEAD-addressed route (a lead's stop signals): `null`
 * to go on, else the `404` a missing lead gets. A tenant-wide caller costs
 * nothing and keeps today's contract.
 */
export async function refuseUnlessLeadStopVisible(
  port: CrmLeadScopePort,
  guard: CrmLeadScopeGuard,
  leadId: string
): Promise<Response | null> {
  return (await port.leadVisible(guard, leadId)) ? null : notFound("Lead");
}

/**
 * The refusal of a TENANT-WIDE-ONLY route (the tenant's follow-up switch and
 * notice cap): `null` to go on for a tenant-wide caller, else `403
 * ACCESS_DENIED` for a caller confined to a business scope. The settings hold no
 * task, signal or rule and carry no scope, so a confined holder of
 * `rules.configure` must not be able to switch follow-up off for every brand.
 * `403` rather than `404`: there is no row whose existence the answer could
 * hide, and it is decided before the idempotent runner (the `crm_leads`
 * precedent, audit M3 of #1814).
 */
export async function refuseUnlessTenantWideCaller(
  port: CrmLeadScopePort,
  guard: CrmLeadScopeGuard
): Promise<Response | null> {
  return (await port.tenantWideOnly(guard))
    ? null
    : fail(403, "ACCESS_DENIED", "Access denied.");
}

/**
 * `422 PIPELINE_NOT_FOUND`: a CONFINED author submitted a rule whose pipeline
 * filter is not one they cover (or no filter at all, which would act on every
 * brand's leads). An uncovered, a nonexistent and an absent pipeline answer
 * alike, so it is not an existence oracle (ADR-0183 section 2). A tenant-wide
 * author is unaffected. `null` to go on.
 */
export async function refuseUncoveredRulePipeline(
  port: CrmLeadScopePort,
  guard: CrmLeadScopeGuard,
  pipelineId: string | null
): Promise<Response | null> {
  if (!(await port.confined(guard))) return null;

  if (pipelineId !== null && (await port.pipelineVisible(guard, pipelineId))) {
    return null;
  }

  return fail(
    422,
    "PIPELINE_NOT_FOUND",
    "The pipeline the rule names is not available."
  );
}

/**
 * The people a CONFINED author named in a PIPELINE rule who could not own work
 * of that pipeline (ADR-0183 section 2, the ADR-0181 section 4 assign rule). The
 * answer is the same `422 USER_NOT_FOUND` as an unknown person. Empty for a
 * tenant-wide author, a tenant-wide rule or enforcement switched off.
 */
export async function ineligibleRuleUsers(
  port: CrmLeadScopePort,
  guard: CrmLeadScopeGuard,
  tx: Sql,
  tenantId: string,
  definition: RuleDefinition,
  now: Date
): Promise<string[]> {
  const pipelineId = definition.trigger.pipelineId;

  if (pipelineId === null || !(await port.confined(guard))) return [];

  const scope: EligibleStaffScope | null =
    await port.eligibilityScope(pipelineId);

  if (scope === null) return [];

  const named = [
    definition.assignee.tenantUserId,
    definition.escalation?.recipientTenantUserId ?? null
  ].filter((id): id is string => id !== null);
  const ineligible: string[] = [];

  for (const id of new Set(named)) {
    if (
      !(await isEligibleStaffMember(
        tx,
        tenantId,
        id,
        { permissionKey: ASSIGNEE_PERMISSION_KEY, scope },
        now,
        officeScopeHierarchyPortAdapter
      ))
    ) {
      ineligible.push(id);
    }
  }

  return ineligible;
}
