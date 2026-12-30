import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { ok } from "../../../../../modules/_shared/api-response";
import { listModerationQueue } from "../../../../../modules/comments/application/comment-moderation";
import {
  COMMENTS_MODERATION_ACTIVITY_CODE,
  COMMENTS_MODULE_KEY
} from "../../../../../modules/comments/domain/comments-permissions";
import type { CommentStatus } from "../../../../../modules/comments/domain/comment-status";

/**
 * `GET /api/v1/comments/admin/queue` — the ABAC-guarded moderation queue (ADR-0041,
 * ported from awcms-micro Issue #271). Status-filtered, keyset-paginated. This is the ONLY surface
 * that exposes moderation metadata (reason codes, masked email, report counts).
 */
const READ_GUARD = {
  moduleKey: COMMENTS_MODULE_KEY,
  activityCode: COMMENTS_MODERATION_ACTIVITY_CODE,
  action: "read" as const
};

const VALID_STATUSES: readonly CommentStatus[] = [
  "pending",
  "approved",
  "rejected",
  "spam",
  "deleted"
];

type Prepared = {
  status: CommentStatus | null;
  cursorCreatedAt: string | null;
  cursorId: string | null;
  limit: number;
};

export const GET = defineTenantRoute<Prepared>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: ({ url }) => {
    const statusParam = url.searchParams.get("status");
    const status =
      statusParam && VALID_STATUSES.includes(statusParam as CommentStatus)
        ? (statusParam as CommentStatus)
        : null;

    return {
      status,
      // Full-precision cursor pair — see `listModerationQueue` on why the
      // timestamp travels as text rather than as a Date.
      cursorCreatedAt: url.searchParams.get("cursor"),
      cursorId: url.searchParams.get("cursorId"),
      limit: Number(url.searchParams.get("limit") ?? 25)
    };
  },
  handler: async ({ tx, tenantId, prepared }) => {
    const { status, cursorCreatedAt, cursorId, limit } = prepared;
    const result = await listModerationQueue(tx, tenantId, {
      status,
      limit: Number.isFinite(limit) ? limit : 25,
      beforeCreatedAt: cursorCreatedAt,
      beforeId: cursorId
    });
    return ok(result);
  }
});
