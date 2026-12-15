import type { APIRoute } from "astro";

import { enqueueModuleContentPurge } from "../../../../../../lib/edge-cache/content-purge";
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
import { log } from "../../../../../../lib/logging/logger";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../modules/_shared/idempotency";
import {
  fetchBlogPostById,
  purgeBlogPost
} from "../../../../../../modules/blog-content/application/blog-post-directory";
import { canPurgePost } from "../../../../../../modules/blog-content/domain/post-status";
import { BLOG_POSTS_LIFECYCLE_KEY } from "../../../../../../modules/blog-content/domain/blog-lifecycle-keys";
import { isBlogResourceId } from "../../../../../../modules/blog-content/domain/blog-resource-id";
import { refuseManualPurgeUnderLegalHold } from "../../../../../../lib/retention/manual-purge-legal-hold";

const PURGE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "posts",
  action: "purge" as const
};

const IDEMPOTENCY_SCOPE = "blog_post_purge";

/**
 * `POST /api/v1/blog/posts/{id}/purge` (Issue #538). Requires explicit
 * `blog_content.posts.purge` permission. Doc issue #538 §ABAC Rules:
 * "Purge is forbidden for published content unless archived or
 * soft-deleted first" (`canPurgePost`) — `409 PURGE_NOT_ALLOWED` otherwise,
 * not a raw constraint error. Hard `DELETE`; the post's
 * `awcms_blog_post_terms` rows are cleaned up by
 * `purgeBlogPost` itself. High-risk mutation: requires `Idempotency-Key`.
 *
 * Legal hold (Issue #2107): an active hold (tenant-wide or scoped to `blog_content.blog_posts`)
 * refuses the purge with `409 LEGAL_HOLD_ACTIVE`, deletes nothing, and audits
 * the refusal at `warning`. The check runs in this transaction after the
 * tenant's shared retention lock, so a hold committed concurrently is honored.
 */
export const POST: APIRoute = async ({ request, params, cookies, locals }) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);
  const postId = params.id;

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  if (!isBlogResourceId(postId)) {
    return fail(400, "VALIDATION_ERROR", "Post id must be a uuid.");
  }

  if (!token) {
    return fail(401, "AUTH_REQUIRED", "Authentication required.");
  }

  const idempotencyKey = request.headers.get("idempotency-key");

  const requestHash = computeRequestHash({ postId, action: "purge" });
  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const correlationId = locals.correlationId;

  return withTenant(sql, tenantId, async (tx) => {
    const auth = await authorizeInTransaction(
      tx,
      tenantId,
      tokenHash,
      now,
      PURGE_GUARD
    );

    if (!auth.allowed) {
      return auth.denied;
    }

    // Allowed — so the caller is entitled to hear what is actually wrong, and
    // the decision log now carries the row saying they were here.
    if (!idempotencyKey) {
      return fail(
        400,
        "IDEMPOTENCY_REQUIRED",
        "Idempotency-Key header is required."
      );
    }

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

    // Issue #2107: an active legal hold overrides a manual purge. The guard runs
    // in THIS transaction, takes the tenant's shared retention lock, and so
    // precedes the DELETE below; a refusal deletes nothing and is not stored for
    // idempotent replay (a hold can be released later).
    const legalHoldRefusal = await refuseManualPurgeUnderLegalHold(
      tx,
      tenantId,
      auth.context.tenantUserId,
      {
        descriptorKey: BLOG_POSTS_LIFECYCLE_KEY,
        moduleKey: "blog_content",
        resourceType: "blog_post",
        resourceId: postId,
        auditAction: "blog.post.purge_refused_legal_hold"
      },
      correlationId
    );

    if (legalHoldRefusal) {
      return legalHoldRefusal;
    }

    const post = await fetchBlogPostById(tx, tenantId, postId, {
      includeDeleted: true
    });

    if (!post) {
      return fail(404, "RESOURCE_NOT_FOUND", "Blog post not found.");
    }

    if (!canPurgePost(post.status, post.deletedAt)) {
      return fail(
        409,
        "PURGE_NOT_ALLOWED",
        "Post must be archived or soft-deleted before it can be purged."
      );
    }

    await purgeBlogPost(tx, tenantId, postId);

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.post.purged",
      resourceType: "blog_post",
      resourceId: postId,
      severity: "critical",
      message: "Blog post purged.",
      correlationId
    });

    log("info", "blog-content.post.purged", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      postId
    });

    // ADR-0042 §Rule 21 (Issue #623), same call the page purge route already
    // makes. A purgeable post is archived or soft-deleted, so the transition
    // that removed it from the public predicate has usually purged already —
    // this is the last opportunity to evict anything derived from a row that is
    // about to stop existing, and a hard delete is not the place to rely on
    // "usually".
    await enqueueModuleContentPurge(
      tx,
      tenantId,
      "blog_content",
      "blog.post.purged"
    );

    const successResponse = ok({ id: postId, status: "purged" });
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
  });
};
