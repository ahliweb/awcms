import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { listSoDConflictEvaluations } from "../../../../../../modules/identity-access/application/sod-conflict-evaluation-log";
import {
  decodeKeysetCursor,
  encodeKeysetCursor
} from "../../../../../../modules/_shared/keyset-pagination";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

const READ_GUARD = {
  moduleKey: "identity_access",
  activityCode: "business_scope_conflicts",
  action: "read" as const
};

type ListPrepared = {
  cursor: { createdAt: string; id: string } | null;
  limit: number;
  ruleKey: string | null;
  conflictDetected: boolean | undefined;
};

/**
 * `GET /api/v1/identity/business-scope/conflicts` (Issue #181) —
 * keyset-paginated, permission-gated SoD conflict evaluation history (the
 * "conflict preview"/audit view). Gated on
 * `identity_access.business_scope_conflicts.read`. Safe projection: rule key,
 * subject id, trigger context, outcome, reason, timestamp only — no
 * request/resource payload.
 */
export const GET = defineTenantRoute<ListPrepared>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const cursorParam = url.searchParams.get("cursor");
    let cursor: { createdAt: string; id: string } | null = null;
    if (cursorParam) {
      const decoded = decodeKeysetCursor(cursorParam);
      if (!decoded) {
        return fail(400, "VALIDATION_ERROR", "cursor is malformed.");
      }
      cursor = decoded;
    }

    const limitParam = url.searchParams.get("limit");
    let limit = DEFAULT_PAGE_SIZE;
    if (limitParam) {
      const parsed = Number(limitParam);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_PAGE_SIZE) {
        return fail(
          400,
          "VALIDATION_ERROR",
          `limit must be a positive number up to ${MAX_PAGE_SIZE}.`
        );
      }
      limit = parsed;
    }

    const ruleKeyParam = url.searchParams.get("ruleKey");
    const conflictDetectedParam = url.searchParams.get("conflictDetected");
    let conflictDetected: boolean | undefined;
    if (conflictDetectedParam === "true") conflictDetected = true;
    else if (conflictDetectedParam === "false") conflictDetected = false;
    else if (conflictDetectedParam) {
      return fail(
        400,
        "VALIDATION_ERROR",
        'conflictDetected must be "true" or "false".'
      );
    }

    return { cursor, limit, ruleKey: ruleKeyParam, conflictDetected };
  },
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, prepared }) => {
    const { cursor, limit, ruleKey, conflictDetected } = prepared;

    const evaluations = await listSoDConflictEvaluations(tx, tenantId, {
      ruleKey: ruleKey ?? undefined,
      conflictDetected,
      limit: limit + 1,
      cursor
    });

    const hasMore = evaluations.length > limit;
    const page = hasMore ? evaluations.slice(0, limit) : evaluations;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeKeysetCursor(last.occurredAtCursor, last.id)
        : null;

    // Strip the internal cursor field from the response projection.
    const conflicts = page.map((row) => ({
      id: row.id,
      ruleKey: row.ruleKey,
      subjectTenantUserId: row.subjectTenantUserId,
      triggerContext: row.triggerContext,
      conflictDetected: row.conflictDetected,
      resolvedVia: row.resolvedVia,
      decisionReason: row.decisionReason,
      occurredAt: row.occurredAt
    }));

    return ok({ conflicts, nextCursor });
  }
});
