import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  listIntakeRules,
  upsertIntakeRule
} from "../../../../../modules/crm-leads/application/intake-rule-directory";
import {
  leadScopeActorFor,
  refuseUnlessTenantWide
} from "../../../../../modules/crm-leads/application/lead-scope";
import {
  auditCrmLeads,
  disabledResponse,
  mutationRefusal,
  prepareMutation,
  runIdempotent,
  versionConflict
} from "../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateUpsertIntakeRule,
  type UpsertIntakeRuleInput
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/intake-rules` (Issue #1674, O8) — the tenant's website
 * form intake rules (at most 200, one per website source). Configuration like the
 * pipeline catalogue: it holds no lead, so it needs `leads.read` and is not
 * narrowed by business scope (ADR-0181 section 8).
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    return ok({ items: await listIntakeRules(context.tx, context.tenantId) });
  }
});

/**
 * `PUT /api/v1/crm-leads/intake-rules` — create or change the rule of ONE website
 * source: the pipeline its submissions become leads in, the kinds (`lead`,
 * `contact`; never `interaction`), the legal basis the controller states, and
 * whether it is ON. A new rule is OFF unless it says otherwise, and an enabled
 * rule must state a basis other than `not_stated` (`400`; the database CHECKs it
 * too). Changing an existing rule needs its `expectedVersion` (`409
 * VERSION_CONFLICT`). High-risk (`pipelines.configure`): `Idempotency-Key`,
 * audited at `warning`, a person only, and TENANT-WIDE callers only (a caller
 * confined by business scope is `403 ACCESS_DENIED`, before anything is read and
 * before the runner, like every configuration write).
 */
export const PUT = defineTenantRoute<{
  idempotencyKey: string;
  input: UpsertIntakeRuleInput;
}>({
  workClass: "interactive",
  prepare: ({ request }) =>
    prepareMutation(request, (raw) => validateUpsertIntakeRule(raw)),
  authorize: CRM_LEADS_GUARDS.configurePipelines,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const confined = await refuseUnlessTenantWide(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.configurePipelines
    );

    if (confined) return confined;

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_intake_rule_upsert",
      prepared.idempotencyKey,
      actor,
      prepared.input,
      async () => {
        const result = await upsertIntakeRule(
          tx,
          tenantId,
          actor,
          prepared.input
        );

        switch (result.outcome) {
          case "pipeline_not_found":
            return fail(422, "PIPELINE_NOT_FOUND", "Pipeline not found.");
          case "pipeline_archived":
            return fail(409, "PIPELINE_ARCHIVED", "The pipeline is archived.");
          case "version_conflict":
            return result.currentVersion === null
              ? fail(
                  409,
                  "VERSION_CONFLICT",
                  "The resource changed since it was read; re-read it and retry."
                )
              : versionConflict(result.currentVersion);
          default:
            break;
        }

        await auditCrmLeads(context, {
          action: "crm_leads.intake_rule.upsert",
          resourceType: "crm_leads_intake_rule",
          resourceId: result.rule.id,
          severity: "warning",
          message:
            result.outcome === "created"
              ? "Website intake rule created."
              : "Website intake rule changed.",
          attributes: {
            sourceKind: result.rule.sourceKind,
            sourceRef: result.rule.sourceRef,
            pipelineId: result.rule.pipelineId,
            kinds: result.rule.kinds,
            legalBasis: result.rule.legalBasis,
            enabled: result.rule.enabled,
            wasEnabled: result.previous?.enabled ?? false,
            version: result.rule.version
          }
        });

        return {
          status: result.outcome === "created" ? 201 : 200,
          body: { ...result.rule }
        };
      }
    );
  }
});
