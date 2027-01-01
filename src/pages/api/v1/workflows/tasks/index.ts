import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { decodeKeysetCursor } from "../../../../../modules/_shared/keyset-pagination";
import { listWorkflowInboxTasks } from "../../../../../modules/workflow-approval/application/workflow-inbox-directory";

const GUARD_REQUEST = {
  moduleKey: "workflow",
  activityCode: "approval",
  action: "read" as const
};

const VALID_STATUSES = new Set([
  "pending",
  "completed",
  "skipped",
  "cancelled"
]);

type TaskListPrepared = {
  statusParam: string;
  cursor: ReturnType<typeof decodeKeysetCursor>;
};

/**
 * `GET /api/v1/workflows/tasks` (Issue 11.1, extended by Issue #747 into
 * the consolidated admin approval inbox). Bearer-session/SSR-cookie auth,
 * guarded by `workflow.approval.read`. Keyset pagination (`cursor` query
 * param, opaque, `(created_at, id)`-based — doc 16 §Pagination keyset),
 * filters `workflowKey`/`resourceType`/`status`/`overdue`, and a safe
 * parameterized `search`.
 */
export const GET = defineTenantRoute<TaskListPrepared>({
  workClass: "interactive",
  authorize: GUARD_REQUEST,
  prepare: ({ url }) => {
    const statusParam = url.searchParams.get("status") ?? "pending";

    if (!VALID_STATUSES.has(statusParam)) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "status must be pending, completed, skipped, or cancelled."
      );
    }

    const cursorParam = url.searchParams.get("cursor");
    const cursor = cursorParam ? decodeKeysetCursor(cursorParam) : null;

    if (cursorParam && !cursor) {
      return fail(400, "VALIDATION_ERROR", "cursor is malformed.");
    }

    return { statusParam, cursor };
  },
  handler: async ({ tx, tenantId, url, now, locals, prepared }) => {
    const { statusParam, cursor } = prepared;

    const result = await listWorkflowInboxTasks(
      tx,
      tenantId,
      {
        workflowKey: url.searchParams.get("workflowKey") ?? undefined,
        resourceType: url.searchParams.get("resourceType") ?? undefined,
        status: statusParam as
          "pending" | "completed" | "skipped" | "cancelled",
        overdueOnly: url.searchParams.get("overdue") === "true",
        search: url.searchParams.get("search") ?? undefined
      },
      now,
      cursor
    );

    return ok(
      {
        tasks: result.tasks.map((task) => ({
          id: task.id,
          nodeId: task.nodeId,
          status: task.status,
          quorumRule: task.quorumRule,
          dueAt: task.dueAt ?? undefined,
          overdue: task.overdue,
          createdAt: task.createdAt.toISOString(),
          instanceId: task.instanceId,
          resourceType: task.resourceType,
          resourceId: task.resourceId,
          requestedByTenantUserId: task.requestedByTenantUserId,
          workflowDefinitionId: task.workflowDefinitionId,
          workflowKey: task.workflowKey,
          workflowName: task.workflowName
        })),
        nextCursor: result.nextCursor
      },
      { correlationId: locals.correlationId }
    );
  }
});
