import type { APIRoute } from "astro";

import { getDatabaseClient } from "../../../../../lib/database/client";
import { recordCounter } from "../../../../../lib/observability/metrics-port";
import {
  checkSharedRateLimit,
  rateLimitKeyForIp,
  resolveClientIp
} from "../../../../../lib/security/rate-limit";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { textFieldProblem } from "../../../../../modules/_shared/body-fields";
import { isKeysetCursorId } from "../../../../../modules/_shared/keyset-pagination";
import {
  reportComment,
  type ReportReason
} from "../../../../../modules/comments/application/comment-service";
import { withCommentsTenant } from "../../../../../modules/comments/application/public-comments-tenant-resolution";
import { hashRequestSignal } from "../../../../../modules/comments/domain/request-hashing";

/**
 * `POST /api/v1/comments/{id}/report` — flag a comment for moderator review
 * (ADR-0041, ported from awcms-micro Issue #271). Rate-bounded per IP and dedup-bounded by the DB unique
 * index (one open flag per comment + reporter IP + reason). Always returns a
 * neutral acknowledgement — never reveals whether the comment exists.
 */
const VALID_REASONS: readonly ReportReason[] = [
  "spam",
  "abuse",
  "offensive",
  "other"
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const POST: APIRoute = async ({ request, clientAddress, params }) => {
  const commentId = params.id;
  if (!commentId)
    return fail(400, "VALIDATION_ERROR", "Comment id is required.");
  // The id is bound to a uuid column; refuse a malformed one before any
  // database work instead of letting PostgreSQL's 22P02 become a 500.
  if (!isKeysetCursorId(commentId))
    return fail(400, "VALIDATION_ERROR", "Invalid comment id.");

  const clientIp = resolveClientIp(request, clientAddress);
  const rate = await checkSharedRateLimit(
    `comments:report:${rateLimitKeyForIp(clientIp)}`,
    {
      maxAttempts: 30,
      windowMs: 60 * 60 * 1000
    }
  );
  if (!rate.allowed) {
    return fail(
      429,
      "RATE_LIMITED",
      "Too many reports from this source.",
      {},
      undefined,
      {
        "retry-after": String(rate.retryAfterSec)
      }
    );
  }

  const bodyRead = await readJsonBody(request);
  if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);
  const body = bodyRead.value;
  const given = isRecord(body) ? body.reason : undefined;
  if (given !== undefined && !VALID_REASONS.includes(given as ReportReason)) {
    return fail(
      400,
      "VALIDATION_ERROR",
      `reason must be one of ${VALID_REASONS.join("|")}.`
    );
  }
  const detailProblem = textFieldProblem(body, [], ["detail"]);
  if (detailProblem) return fail(400, "VALIDATION_ERROR", detailProblem);

  const reason = (given as ReportReason | undefined) ?? "other";
  const detail =
    isRecord(body) && typeof body.detail === "string"
      ? body.detail.slice(0, 1000)
      : null;

  const sql = getDatabaseClient();
  await withCommentsTenant(sql, request, async (tx, tenant) => {
    const result = await reportComment(tx, tenant.tenantId, commentId, {
      reporterIpHash: hashRequestSignal(tenant.tenantId, clientIp) ?? "unknown",
      reason,
      detail
    });
    if (result.ok) recordCounter("comments_reports_total", { reason });
    return result;
  });

  // Neutral acknowledgement regardless of outcome — no existence oracle.
  return ok({ status: "received" });
};
