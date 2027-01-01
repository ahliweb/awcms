import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { factDescriptionErrors } from "../../../../../../modules/workflow-approval/domain/workflow-definition-lifecycle";
import { fail, ok } from "../../../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import { getWorkflowDefinitionById } from "../../../../../../modules/workflow-approval/application/workflow-definition-directory";
import { validateWorkflowGraph } from "../../../../../../modules/workflow-approval/domain/workflow-graph";
import { getWorkflowConditionResolverNames } from "../../../../../../modules/workflow-approval/infrastructure/condition-action-registry";

const READ_GUARD = {
  moduleKey: "workflow",
  activityCode: "definition",
  action: "read" as const
};

type ValidateRequestBody = { graph?: unknown; factsSchema?: unknown };

type ValidatePrepared = { id: string; body: ValidateRequestBody | null };

/**
 * `POST /api/v1/workflows/definitions/{id}/validate` (Issue #747) — a
 * read-only, non-persisting dry-run of `validateWorkflowGraph`. With no
 * body, validates the STORED definition's current graph/factsSchema;
 * with a body, validates the CANDIDATE graph/factsSchema (e.g. a draft
 * edit not yet saved) instead — useful for an editor's "check before
 * save" flow.
 */
export const POST = defineTenantRoute<ValidatePrepared>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: async ({ request, params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Definition id is required.");

    const bodyRead = await readJsonBody<ValidateRequestBody>(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { id, body: bodyRead.value };
  },
  handler: async ({ tx, tenantId, locals, prepared }) => {
    const { id, body } = prepared;

    const definition = await getWorkflowDefinitionById(tx, tenantId, id);

    if (!definition) {
      return fail(404, "RESOURCE_NOT_FOUND", "Workflow definition not found.");
    }

    const graph = body?.graph ?? definition.graph;
    const factsSchema = body?.factsSchema ?? definition.facts_schema;
    const result = validateWorkflowGraph(
      graph,
      factsSchema,
      getWorkflowConditionResolverNames()
    );

    const errors = [
      ...(result.valid ? [] : result.errors),
      ...factDescriptionErrors(body?.factsSchema)
    ];

    return ok(
      errors.length === 0 ? { valid: true } : { valid: false, errors },
      { correlationId: locals.correlationId }
    );
  }
});
