import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import {
  createWorkflowDefinition,
  listWorkflowDefinitions,
  InvalidWorkflowGraphError
} from "../../../../../modules/workflow-approval/application/workflow-definition-directory";
import { validateCreateWorkflowDefinitionRequestBody } from "../../../../../modules/workflow-approval/domain/workflow-definition-lifecycle";

const READ_GUARD = {
  moduleKey: "workflow",
  activityCode: "definition",
  action: "read" as const
};
const CREATE_GUARD = {
  moduleKey: "workflow",
  activityCode: "definition",
  action: "create" as const
};

function serializeDefinition(row: {
  id: string;
  workflow_key: string;
  name: string;
  description: string | null;
  version: number;
  lifecycle_status: string;
  graph: unknown;
  facts_schema: unknown;
  published_at: Date | null;
  retired_at: Date | null;
  created_at: Date;
  updated_at: Date;
}) {
  return {
    id: row.id,
    workflowKey: row.workflow_key,
    name: row.name,
    description: row.description ?? undefined,
    version: row.version,
    lifecycleStatus: row.lifecycle_status,
    graph: row.graph,
    factsSchema: row.facts_schema,
    publishedAt: row.published_at ? row.published_at.toISOString() : undefined,
    retiredAt: row.retired_at ? row.retired_at.toISOString() : undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

type ListPrepared = { lifecycleStatus: string | null };

/**
 * `GET /api/v1/workflows/definitions` (Issue #747) — one row per distinct
 * `workflowKey` (latest version, or latest matching `lifecycleStatus`
 * filter). See `GET /api/v1/workflows/definitions/{id}` for full version
 * history.
 */
export const GET = defineTenantRoute<ListPrepared>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: ({ url }) => {
    const lifecycleStatus = url.searchParams.get("lifecycleStatus");

    if (
      lifecycleStatus &&
      lifecycleStatus !== "draft" &&
      lifecycleStatus !== "active" &&
      lifecycleStatus !== "retired"
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "lifecycleStatus must be draft, active, or retired."
      );
    }

    return { lifecycleStatus };
  },
  handler: async ({ tx, tenantId, locals, prepared }) => {
    const { lifecycleStatus } = prepared;

    const rows = await listWorkflowDefinitions(tx, tenantId, {
      lifecycleStatus: (lifecycleStatus ?? undefined) as
        "draft" | "active" | "retired" | undefined
    });

    return ok(
      { definitions: rows.map(serializeDefinition) },
      { correlationId: locals.correlationId }
    );
  }
});

type CreatePrepared = {
  validation: ReturnType<typeof validateCreateWorkflowDefinitionRequestBody>;
};

/**
 * `POST /api/v1/workflows/definitions` (Issue #747) — creates a new
 * `draft` version 1 definition (or, if `workflowKey` already has version
 * history, the next draft version). Guarded by `workflow.definition.create`.
 */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: CREATE_GUARD,
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return {
      validation: validateCreateWorkflowDefinitionRequestBody(bodyRead.value)
    };
  },
  handler: async ({ tx, tenantId, auth, locals, prepared }) => {
    const { validation } = prepared;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Definition input is invalid.",
        {},
        validation.errors
      );
    }

    try {
      const created = await createWorkflowDefinition(tx, {
        tenantId,
        workflowKey: validation.value.workflowKey,
        name: validation.value.name,
        description: validation.value.description,
        graph: validation.value.graph,
        factsSchema: validation.value.factsSchema,
        createdByTenantUserId: auth.context.tenantUserId
      });

      return ok(
        { definition: serializeDefinition(created) },
        { correlationId: locals.correlationId }
      );
    } catch (error) {
      // tx-swallow-ok: The workflow module raises this domain error from
      // application code on a healthy transaction (it never catches a
      // database error beneath it), so returning here commits a valid
      // transaction.
      if (error instanceof InvalidWorkflowGraphError) {
        return fail(400, "VALIDATION_ERROR", error.message, {}, error.errors);
      }
      throw error;
    }
  }
});
