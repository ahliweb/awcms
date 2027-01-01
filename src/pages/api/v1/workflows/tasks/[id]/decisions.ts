import type { APIRoute } from "astro";
import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../../../lib/database/client";
import { withTenant } from "../../../../../../lib/database/tenant-context";
import {
  authorizeInTransaction,
  resolveAuthInputs
} from "../../../../../../modules/identity-access/application/access-guard";
import { hashSessionToken } from "../../../../../../lib/auth/session-token";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import { checkRouteRateLimit } from "../../../../../../modules/_shared/route-rate-limit";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import { recordHistogram } from "../../../../../../lib/observability/metrics-port";
import { validateWorkflowDecisionRequestBody } from "../../../../../../modules/workflow-approval/domain/workflow-transition";
import {
  fetchTaskWithInstanceForDecision,
  findEligibleAssignment,
  recordWorkflowTaskDecision
} from "../../../../../../modules/workflow-approval/application/workflow-instance-decision";

const GUARD_ACTIVITY = { moduleKey: "workflow", activityCode: "approval" };
const IDEMPOTENCY_SCOPE = "workflow_task_decision";
// No notification port is injected here, so `notify` graph nodes advance to
// `next` without sending anything.
//
// This comment used to say the reason was that "the `email` module has not been
// ported yet". **That is false and has been for some time** (finding D15):
// `email` is a live module in this repo and it OWNS the concrete adapter,
// `src/modules/email/application/workflow-notification-port-adapter.ts` — which
// has zero importers, so the adapter and the comment were each other's alibi.
//
// It is still not injected, and that is now a decision rather than an
// oversight. Nothing can reach this path: `startWorkflowInstance` has no
// caller and no route creates an instance, so no task exists to decide on.
// Wiring a port into an unreachable path would add a second thing that is
// declared and never runs — and it would put an announcement enqueue inside
// the decision transaction with no way to exercise the failure. Inject it in
// the same change that gives instance creation a caller, where the wiring can
// actually be tested.

/**
 * `POST /api/v1/workflows/tasks/{id}/decisions` (Issue 11.1, evolved by
 * Issue #747 for quorum/delegation). Guarded by `workflow.approval.approve`
 * (same action for both "approve" and "reject" — the permission is the
 * ability to decide). The task's instance's `requested_by_tenant_user_id`
 * is looked up BEFORE calling the guard so the EXISTING, unchanged
 * self-approval denial in `identity-access/domain/access-control.ts`
 * (Issue 2.4) has the right value to compare against
 * `context.tenantUserId`. A SEPARATE, narrower check
 * (`findEligibleAssignment`) then confirms the caller is actually one of
 * THIS task's eligible deciders (directly assigned, or an active
 * delegate) — a business rule ABAC has no notion of.
 *
 * High-risk mutation: requires `Idempotency-Key`. Same key + same request
 * body hash replays the stored response; same key + different hash ->
 * `409 IDEMPOTENCY_CONFLICT`; task no longer `pending` -> also `409`.
 */
export const POST: APIRoute = async ({
  request,
  params,
  cookies,
  locals,
  clientAddress,
  routePattern
}) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);
  const taskId = params.id;

  if (!tenantId)
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  if (!taskId) return fail(400, "VALIDATION_ERROR", "Task id is required.");
  if (!token) return fail(401, "AUTH_REQUIRED", "Authentication required.");

  const idempotencyKey = request.headers.get("idempotency-key");

  const bodyRead = await readJsonBody(request);

  if (bodyRead.tooLarge) {
    return bodyTooLargeResponse(bodyRead.limitBytes);
  }

  const validation = validateWorkflowDecisionRequestBody(bodyRead.value);

  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const correlationId = locals.correlationId;
  const decisionStartedAt = Date.now();

  return withTenant(
    sql,
    tenantId,
    async (tx) => {
      // Look up the task/instance BEFORE the real guard so self-approval
      // resourceAttributes are populated — see doc comment above.
      const task = await fetchTaskWithInstanceForDecision(tx, tenantId, taskId);

      const guardRequest = {
        ...GUARD_ACTIVITY,
        action: "approve" as const,
        resourceType: "workflow_task",
        resourceId: taskId,
        resourceAttributes: {
          tenantId,
          requestedByTenantUserId: task?.requested_by_tenant_user_id
        }
      };

      const auth = await authorizeInTransaction(
        tx,
        tenantId,
        tokenHash,
        now,
        guardRequest
      );

      if (!auth.allowed) {
        return auth.denied;
      }

      // ADR-0193 step 4: the guard reads the task row in this transaction (the
      // self-approval denial needs the requester), which the route factory
      // cannot express, so the limiter is charged here: after ALLOW, before the
      // input refusals and the idempotency lookup.
      const limited = await checkRouteRateLimit({
        request,
        routePattern,
        clientAddress,
        tenantId,
        auth,
        tx
      });
      if (limited) return limited;

      // Allowed — so the caller is entitled to hear what is actually wrong, and
      // the decision log now carries the row saying they were here.
      if (!idempotencyKey) {
        return fail(
          400,
          "IDEMPOTENCY_REQUIRED",
          "Idempotency-Key header is required."
        );
      }

      if (!validation.valid) {
        return fail(
          400,
          "VALIDATION_ERROR",
          "Decision input is invalid.",
          {},
          validation.errors
        );
      }

      const { decision, reason } = validation.value;
      const requestHash = computeRequestHash({ taskId, decision, reason });

      const existingIdempotency = await findIdempotencyRecord(
        tx,
        tenantId,
        IDEMPOTENCY_SCOPE,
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

      if (!task) {
        return fail(404, "RESOURCE_NOT_FOUND", "Workflow task not found.");
      }

      if (task.status !== "pending") {
        return fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Task decision has already been recorded."
        );
      }

      const assignment = await findEligibleAssignment(
        tx,
        tenantId,
        taskId,
        auth.context.tenantUserId,
        task.workflow_key,
        task.resource_type,
        now
      );

      if (!assignment) {
        return fail(
          403,
          "ACCESS_DENIED",
          "You are not an eligible decider for this task (not directly assigned, and no active delegation names you)."
        );
      }

      const result = await recordWorkflowTaskDecision(tx, {
        tenantId,
        taskId,
        task,
        assignment,
        decidingTenantUserId: auth.context.tenantUserId,
        decision,
        reason,
        now,
        correlationId
      });

      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: auth.context.tenantUserId,
        moduleKey: "workflow",
        action: decision,
        resourceType: "workflow_instance",
        resourceId: result.instanceId,
        severity: "warning",
        message: `Workflow task decision recorded: ${decision}.`,
        attributes: { decision, reason, taskId },
        correlationId
      });

      recordHistogram(
        "workflow_task_decision_duration_ms",
        Date.now() - decisionStartedAt,
        {
          outcome:
            result.instanceStatus ??
            (decision === "approve" ? "approved" : "rejected")
        }
      );

      const responseData = {
        taskId,
        decision,
        instanceId: result.instanceId,
        taskCompleted: result.taskCompleted,
        instanceFinished: result.instanceFinished,
        instanceStatus: result.instanceStatus ?? "pending"
      };
      const successResponse = ok(responseData, { correlationId });
      const successBody = await successResponse.clone().json();

      await saveIdempotencyRecord(
        tx,
        tenantId,
        IDEMPOTENCY_SCOPE,
        idempotencyKey,
        userIdempotencyActor(auth.context.tenantUserId),
        requestHash,
        200,
        successBody
      );

      return successResponse;
    },
    { workClass: "interactive" }
  );
};
