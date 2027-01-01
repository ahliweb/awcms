import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { textFieldProblem } from "../../../../../modules/_shared/body-fields";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../modules/_shared/idempotency";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  getWorkflowDefinitionById,
  listWorkflowDefinitionVersions,
  softDeleteDraftWorkflowDefinition,
  updateDraftWorkflowDefinition,
  InvalidWorkflowGraphError,
  WorkflowDefinitionLifecycleError,
  type WorkflowDefinitionRow
} from "../../../../../modules/workflow-approval/application/workflow-definition-directory";
import { validateUpdateWorkflowDefinitionRequestBody } from "../../../../../modules/workflow-approval/domain/workflow-definition-lifecycle";

const READ_GUARD = {
  moduleKey: "workflow",
  activityCode: "definition",
  action: "read" as const
};
const UPDATE_GUARD = {
  moduleKey: "workflow",
  activityCode: "definition",
  action: "update" as const
};
const DELETE_GUARD = {
  moduleKey: "workflow",
  activityCode: "definition",
  action: "delete" as const
};
const DELETE_IDEMPOTENCY_SCOPE = "workflow_definition_delete";

function serializeDefinition(row: WorkflowDefinitionRow) {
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

/** `GET /api/v1/workflows/definitions/{id}` (Issue #747) — detail + full version history for the same `workflowKey`. */
export const GET = defineTenantRoute<{ id: string }>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: ({ params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Definition id is required.");

    return { id };
  },
  handler: async ({ tx, tenantId, locals, prepared }) => {
    const { id } = prepared;

    const definition = await getWorkflowDefinitionById(tx, tenantId, id);

    if (!definition) {
      return fail(404, "RESOURCE_NOT_FOUND", "Workflow definition not found.");
    }

    const versions = await listWorkflowDefinitionVersions(
      tx,
      tenantId,
      definition.workflow_key
    );

    return ok(
      {
        definition: serializeDefinition(definition),
        versions: versions.map(serializeDefinition)
      },
      { correlationId: locals.correlationId }
    );
  }
});

type UpdatePrepared = {
  id: string;
  validation: ReturnType<typeof validateUpdateWorkflowDefinitionRequestBody>;
};

/** `PUT /api/v1/workflows/definitions/{id}` (Issue #747) — updates a `draft` definition IN PLACE. 409 if the definition is not a draft (use `POST .../new-version` instead). */
export const PUT = defineTenantRoute<UpdatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: UPDATE_GUARD,
  prepare: async ({ request, params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Definition id is required.");

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return {
      id,
      validation: validateUpdateWorkflowDefinitionRequestBody(bodyRead.value)
    };
  },
  handler: async ({ tx, tenantId, locals, prepared }) => {
    const { id, validation } = prepared;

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
      const updated = await updateDraftWorkflowDefinition(tx, {
        tenantId,
        definitionId: id,
        name: validation.value.name,
        description: validation.value.description,
        graph: validation.value.graph,
        factsSchema: validation.value.factsSchema
      });

      return ok(
        { definition: serializeDefinition(updated) },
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
      if (error instanceof WorkflowDefinitionLifecycleError) {
        if (error.message.includes("not found")) {
          return fail(404, "RESOURCE_NOT_FOUND", error.message);
        }
        return fail(409, "INVALID_STATUS_TRANSITION", error.message);
      }
      throw error;
    }
  }
});

type DeletePrepared = { id: string; body: { reason?: unknown } | null };

/**
 * `DELETE /api/v1/workflows/definitions/{id}` (Issue #747) — soft-deletes
 * a `draft` definition. 409 for any non-draft (published/retired version
 * history is permanent). High-risk (`delete` is in `HIGH_RISK_ACTIONS`) —
 * requires `Idempotency-Key`, fully audited (security-auditor finding,
 * PR #778 — both were previously missing).
 */
export const DELETE = defineTenantRoute<DeletePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: DELETE_GUARD,
  prepare: async ({ request, params }) => {
    const id = params.id;
    if (!id) return fail(400, "VALIDATION_ERROR", "Definition id is required.");

    const bodyRead = await readJsonBody<{ reason?: unknown }>(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { id, body: bodyRead.value };
  },
  handler: async ({ tx, tenantId, auth, request, locals, prepared }) => {
    const { id, body } = prepared;
    const idempotencyKey = request.headers.get("idempotency-key");
    const reason = typeof body?.reason === "string" ? body.reason : undefined;
    const requestHash = computeRequestHash({ id, action: "delete", reason });

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

    const problem = textFieldProblem(body, ["reason"]);
    if (problem) return fail(400, "VALIDATION_ERROR", problem);

    const existingIdempotency = await findIdempotencyRecord(
      tx,
      tenantId,
      DELETE_IDEMPOTENCY_SCOPE,
      idempotencyKey,
      userIdempotencyActor(auth.context.tenantUserId)
    );

    if (existingIdempotency) {
      if (existingIdempotency.requestHash !== requestHash) {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
      }
      return jsonResponse(existingIdempotency.responseBody, {
        status: existingIdempotency.responseStatus
      });
    }

    try {
      const existing = await getWorkflowDefinitionById(tx, tenantId, id);

      await softDeleteDraftWorkflowDefinition(tx, {
        tenantId,
        definitionId: id,
        deletedByTenantUserId: auth.context.tenantUserId,
        deleteReason: reason
      });

      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        moduleKey: "workflow",
        action: "delete",
        resourceType: "workflow_definition",
        resourceId: id,
        severity: "warning",
        message: `Workflow definition draft "${existing?.workflow_key ?? id}" soft-deleted.`,
        attributes: {
          workflowKey: existing?.workflow_key,
          version: existing?.version,
          reason
        },
        correlationId: locals.correlationId
      });

      const successResponse = ok(
        { id },
        { correlationId: locals.correlationId }
      );
      const successBody = await successResponse.clone().json();

      await saveIdempotencyRecord(
        tx,
        tenantId,
        DELETE_IDEMPOTENCY_SCOPE,
        idempotencyKey,
        userIdempotencyActor(auth.context.tenantUserId),
        requestHash,
        200,
        successBody
      );

      return successResponse;
    } catch (error) {
      // tx-swallow-ok: The workflow module raises this domain error from
      // application code on a healthy transaction (it never catches a
      // database error beneath it), so returning here commits a valid
      // transaction.
      if (error instanceof WorkflowDefinitionLifecycleError) {
        if (error.message.includes("not found")) {
          return fail(404, "RESOURCE_NOT_FOUND", error.message);
        }
        return fail(409, "INVALID_STATUS_TRANSITION", error.message);
      }
      throw error;
    }
  }
});
