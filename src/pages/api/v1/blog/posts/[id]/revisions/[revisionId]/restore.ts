import type { APIRoute } from "astro";

import { enqueueModuleContentPurge } from "../../../../../../../../lib/edge-cache/content-purge";
import {
  contentBlocksToPortableText,
  readLegacyBlocks
} from "../../../../../../../../modules/blog-content/domain/portable-text-conversion";

import {
  fail,
  jsonResponse,
  ok
} from "../../../../../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../../../../../lib/database/client";
import { withTenant } from "../../../../../../../../lib/database/tenant-context";
import {
  authorizeInTransaction,
  resolveAuthInputs
} from "../../../../../../../../modules/identity-access/application/access-guard";
import { hashSessionToken } from "../../../../../../../../lib/auth/session-token";
import { recordAuditEvent } from "../../../../../../../../modules/logging/application/audit-log";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../../../../../../../modules/_shared/idempotency";
import {
  fetchBlogPostById,
  updateBlogPost
} from "../../../../../../../../modules/blog-content/application/blog-post-directory";
import {
  createBlogRevision,
  fetchBlogRevisionById
} from "../../../../../../../../modules/blog-content/application/blog-revision-directory";
import { validateNewsMediaReferencesForFullOnlineR2Mode } from "../../../../../../../../modules/blog-content/application/news-media-reference-gate";
import { validateVideoNewsThumbnailReferencesForFullOnlineR2Mode } from "../../../../../../../../modules/blog-content/application/video-news-thumbnail-reference-gate";
import { mediaLibraryPortAdapter } from "../../../../../../../../modules/media-library/application/media-library-port-adapter";
import { repairPortableTextKeys } from "../../../../../../../../modules/blog-content/domain/portable-text-key-repair";
import { validatePortableTextDocument } from "../../../../../../../../modules/blog-content/domain/portable-text-validation";
import { validateAndNormalizeContentJsonVideoBlocks } from "../../../../../../../../modules/blog-content/domain/video-news-block-validation";

const RESTORE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "revisions",
  action: "restore" as const
};

const IDEMPOTENCY_SCOPE = "blog_revision_restore";

/**
 * `POST /api/v1/blog/posts/{id}/revisions/{revisionId}/restore` (Issue
 * #541). Requires explicit `blog_content.revisions.restore` permission
 * (doc issue #541 §Revision Rules: "restore requires explicit permission").
 * Restoring never overwrites revision history — it writes the target
 * revision's content back onto the live post (`updateBlogPost`) and then
 * appends a *new* revision snapshotting that write (`createBlogRevision`),
 * so `awcms_blog_revisions` stays append-only (module README §Skema
 * data, point 5). High-risk mutation: requires `Idempotency-Key`.
 */
export const POST: APIRoute = async ({ request, params, cookies, locals }) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);
  const postId = params.id;
  const revisionId = params.revisionId;

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  if (!postId || !revisionId) {
    return fail(
      400,
      "VALIDATION_ERROR",
      "Post id and revision id are required."
    );
  }

  if (!token) {
    return fail(401, "AUTH_REQUIRED", "Authentication required.");
  }

  const idempotencyKey = request.headers.get("idempotency-key");

  const requestHash = computeRequestHash({
    postId,
    revisionId,
    action: "restore"
  });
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
      RESTORE_GUARD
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

    const post = await fetchBlogPostById(tx, tenantId, postId);

    if (!post) {
      return fail(404, "RESOURCE_NOT_FOUND", "Blog post not found.");
    }

    const revision = await fetchBlogRevisionById(
      tx,
      tenantId,
      "post",
      postId,
      revisionId
    );

    if (!revision) {
      return fail(404, "RESOURCE_NOT_FOUND", "Revision not found.");
    }

    // Issue #636 (security-auditor finding, PR #666 review): a revision can
    // predate full-online R2-only mode being turned on for this tenant, or
    // can reference a mediaObjectId that has since become unsafe (soft-
    // deleted/orphaned) — restoring it must be re-validated exactly like a
    // live PATCH would be, otherwise `revisions.restore` is a silent
    // bypass of the very validation this issue exists to enforce. Revisions
    // never snapshot `featuredMediaId` (see blog-post-directory.ts's
    // revision-policy exclusion list), so only `contentJson` needs
    // re-checking here.
    const mediaReferenceValidation =
      await validateNewsMediaReferencesForFullOnlineR2Mode(
        tx,
        tenantId,
        {
          featuredMediaId: undefined,
          contentJson: revision.contentJson
        },
        mediaLibraryPortAdapter
      );

    if (!mediaReferenceValidation.valid) {
      return fail(
        422,
        "NEWS_MEDIA_REFERENCE_INVALID",
        "This revision references image(s) that are not valid R2 media objects in full-online R2-only mode and cannot be restored.",
        {},
        mediaReferenceValidation.errors
      );
    }

    // Issue #639 — same "restore must re-validate exactly like a live PATCH
    // would" reasoning as the #636 comment above, extended to `video_news`
    // blocks: (1) unconditional structural re-validation (a revision from
    // before this issue existed cannot contain a `video_news` block at all,
    // but this stays correct for any FUTURE revision that does), and (2)
    // the R2-only-mode-gated thumbnail reference check.
    const videoBlockValidation = validateAndNormalizeContentJsonVideoBlocks(
      revision.contentJson
    );

    if (!videoBlockValidation.valid) {
      return fail(
        422,
        "NEWS_MEDIA_REFERENCE_INVALID",
        "This revision contains an invalid video_news block and cannot be restored.",
        {},
        videoBlockValidation.errors
      );
    }

    const normalizedContentJson = videoBlockValidation.value;

    const videoThumbnailValidation =
      await validateVideoNewsThumbnailReferencesForFullOnlineR2Mode(
        tx,
        tenantId,
        normalizedContentJson,
        mediaLibraryPortAdapter
      );

    if (!videoThumbnailValidation.valid) {
      return fail(
        422,
        "NEWS_MEDIA_REFERENCE_INVALID",
        "This revision references video thumbnail(s) that are not valid R2 media objects in full-online R2-only mode and cannot be restored.",
        {},
        videoThumbnailValidation.errors
      );
    }

    // ADR-0100 — a revision written BEFORE the cutover carries an empty
    // `bodyPortableText` and its real body in `contentJson.blocks`. Restoring it
    // verbatim would blank the post, and nothing would fail: the row would be
    // valid and the page would just be empty. So an empty body is converted
    // from the revision's own envelope rather than trusted.
    //
    // This is the "restore revision bypasses the new write path" defect class
    // this epic has already hit once, closed at the one call site that can
    // reintroduce a legacy body into a live post.
    const rawRestoredBody =
      revision.bodyPortableText.length > 0
        ? revision.bodyPortableText
        : contentBlocksToPortableText(
            readLegacyBlocks(normalizedContentJson) ?? []
          );

    // A restore is a write, so it meets the same write-time rules as a live
    // PATCH (ADR-0100). Two kinds of old revision exist:
    //
    // - duplicate `_key`s, written by editors before the uniqueness rule:
    //   REPAIRED here (same pure repair the editor uses on load), because the
    //   keys carry no meaning to an author and refusing would lock a legitimate
    //   restore behind a defect the author cannot see;
    // - invisible or control characters, or anything else the validator
    //   refuses: REJECTED with 422 and the validator's block-numbered messages,
    //   because removing characters from an old article silently is exactly
    //   what the standard (section 3.6) forbids. The author edits the revision's
    //   text in the live post instead.
    const restoredBody = repairPortableTextKeys(rawRestoredBody)
      .document as typeof rawRestoredBody;
    const restoredBodyValidation = validatePortableTextDocument(restoredBody);

    if (!restoredBodyValidation.valid) {
      return fail(
        422,
        "VALIDATION_ERROR",
        "This revision's body no longer passes the current content rules and cannot be restored as is.",
        {},
        restoredBodyValidation.errors
      );
    }

    const updated = await updateBlogPost(tx, tenantId, postId, {
      title: revision.title,
      contentJson: normalizedContentJson,
      bodyPortableText: restoredBody,
      excerpt: revision.excerpt,
      seoTitle: revision.seoTitle,
      metaDescription: revision.metaDescription,
      canonicalUrl: revision.canonicalUrl
    });

    if (!updated) {
      return fail(404, "RESOURCE_NOT_FOUND", "Blog post not found.");
    }

    await createBlogRevision(
      tx,
      tenantId,
      "post",
      postId,
      auth.context.tenantUserId,
      {
        title: updated.title,
        contentJson: updated.contentJson,
        contentText: updated.contentText,
        bodyPortableText: updated.bodyPortableText,
        excerpt: updated.excerpt,
        seoTitle: updated.seoTitle,
        metaDescription: updated.metaDescription,
        canonicalUrl: updated.canonicalUrl,
        status: updated.status
      },
      `Restored from revision ${revision.revisionNumber}.`,
      correlationId
    );

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "blog.post.revision_restored",
      resourceType: "blog_post",
      resourceId: postId,
      severity: "warning",
      message: `Blog post restored from revision ${revision.revisionNumber}: ${updated.slug}.`,
      attributes: { revisionId, revisionNumber: revision.revisionNumber },
      correlationId
    });

    // ADR-0042 §Rule 21 (Issue #623). Not in that issue's enumeration — it
    // listed the `[id]/` directory and this route lives one level down — but it
    // is the same defect on the same resource, and a worse one: restoring a
    // revision rewrites the BODY of a post that may be published right now, so
    // the edge would keep serving the text an editor just replaced.
    await enqueueModuleContentPurge(
      tx,
      tenantId,
      "blog_content",
      "blog.post.revision_restored"
    );

    const successResponse = ok(updated);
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
