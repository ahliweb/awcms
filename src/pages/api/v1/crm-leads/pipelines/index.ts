import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  leadScopeActorFor,
  refuseUnlessPipelineCreateAllowed
} from "../../../../../modules/crm-leads/application/lead-scope";
import {
  createPipeline,
  listPipelines
} from "../../../../../modules/crm-leads/application/pipeline-directory";
import {
  auditCrmLeads,
  disabledResponse,
  mutationRefusal,
  prepareMutation,
  runIdempotent
} from "../../../../../modules/crm-leads/application/route-support";
import { officeScopeHierarchyPortAdapter } from "../../../../../modules/tenant-admin/application/office-scope-hierarchy-port-adapter";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateCreatePipeline,
  type CreatePipelineInput
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/** `GET /api/v1/crm-leads/pipelines` (Issue #1166) — the tenant's pipelines (at most 200). */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    return ok({ items: await listPipelines(context.tx, context.tenantId) });
  }
});

/**
 * `POST /api/v1/crm-leads/pipelines` — create a pipeline with its FIRST
 * immutable revision (stages, closed categories, allowed edges with closed
 * guards). The code is unique per tenant (`409 PIPELINE_CODE_TAKEN`).
 * High-risk (`configure`): `Idempotency-Key`, audited at `warning`.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: CreatePipelineInput;
}>({
  workClass: "interactive",
  prepare: ({ request }) => prepareMutation(request, validateCreatePipeline),
  authorize: CRM_LEADS_GUARDS.configurePipelines,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    // A pipeline's scope is what confines its leads (ADR-0181 section 1), so a
    // caller confined to a business scope may only create a pipeline inside a
    // scope it covers (Issue #2153): a tenant-wide pipeline, or one of an
    // uncovered scope, is refused with the uniform `403 ACCESS_DENIED`. This is
    // decided BEFORE the scope is resolved below, so a confined caller cannot
    // probe which offices exist, and before the idempotent runner, so a replay
    // is refused too. A tenant-wide caller is not asked anything.
    const confined = await refuseUnlessPipelineCreateAllowed(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.configurePipelines,
      prepared.input.scope
    );

    if (confined) return confined;

    // A pipeline's scope is what confines its leads (ADR-0181 section 1), so a
    // scope the hierarchy port cannot resolve is refused when the pipeline is
    // created: a pipeline of an unresolvable scope would hold leads that no
    // confined person can ever see. Answered before the idempotent runner, so
    // a refusal is never stored for replay.
    if (prepared.input.scope) {
      const resolution = await officeScopeHierarchyPortAdapter.resolveScope(
        tx,
        tenantId,
        prepared.input.scope.type,
        prepared.input.scope.id
      );

      if (!resolution.resolved) {
        return fail(
          422,
          "SCOPE_UNRESOLVED",
          "The business scope does not exist in this tenant."
        );
      }
    }

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_pipeline_create",
      prepared.idempotencyKey,
      actor,
      prepared.input,
      async () => {
        const result = await createPipeline(
          tx,
          tenantId,
          actor,
          prepared.input
        );

        if (result.outcome === "code_taken") {
          return fail(
            409,
            "PIPELINE_CODE_TAKEN",
            "This pipeline code is already in use."
          );
        }

        await auditCrmLeads(context, {
          action: "crm_leads.pipeline.create",
          resourceType: "crm_leads_pipeline",
          resourceId: result.pipeline.id,
          severity: "warning",
          message: "Lead pipeline created with its first revision.",
          attributes: {
            code: result.pipeline.code,
            revisionNumber: 1,
            definitionHash: result.pipeline.currentRevision.definitionHash,
            stageCount: result.pipeline.currentRevision.stages.length,
            transitionCount: result.pipeline.currentRevision.transitions.length
          }
        });

        return { status: 201, body: result.pipeline };
      }
    );
  }
});
