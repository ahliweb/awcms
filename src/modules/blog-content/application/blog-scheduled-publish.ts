import { enqueueModuleContentPurge } from "../../../lib/edge-cache/content-purge";
import { readOutboundHold } from "../../../lib/database/outbound-hold";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { log } from "../../../lib/logging/logger";
import {
  recordAuditEvent,
  recordAuditEvents,
  type AuditEventInput
} from "../../logging/application/audit-log";
import { createBlogRevisions } from "./blog-revision-directory";
import type { PortableTextDocument } from "../domain/portable-text";
import { fetchPostTermIdsForPosts } from "./blog-taxonomy-directory";
import { fetchBlogSettings } from "./blog-settings-directory";
import { evaluateContentQualityChecklistForBatch } from "./content-quality-checklist-gate";
import type { MediaLibraryPort } from "../../_shared/ports/media-library-port";
import type { SocialPublishingPort } from "../../_shared/ports/social-publishing-port";

/**
 * Scheduled publishing (Issue #541, doc issue #541 §Scheduled Publishing
 * Rules). A post becomes due when `status = 'scheduled' AND scheduled_at <=
 * now()` — the same `awcms_blog_posts` predicate every other lifecycle
 * transition in this module already checks (`isValidStatusTransition`
 * governs the *legality* of scheduled -> published; this job is the thing
 * that actually performs it once due, since there is no external
 * cron/provider integration in scope for #541).
 *
 * Issue #640 restructured this from a single set-based `UPDATE` into a
 * per-post loop: the content quality checklist must gate this transition
 * too, not just the interactive `POST .../publish`/`.../schedule` endpoints
 * — otherwise a tenant could bypass the checklist entirely by scheduling a
 * post BEFORE the tenant applied full-online R2-only mode (or before an
 * editor fixed a since-flagged problem) and simply waiting for it to become
 * due, the exact class of gap Issue #636's "restore revision" bypass
 * already taught this epic to close for every new write/transition path.
 * A post whose checklist fails at due-time is left `scheduled` (not
 * silently published, not silently un-scheduled) and reported via a
 * dedicated audit event — an operator/editor can inspect and fix it, and it
 * then publishes on the next run. The refusal is remembered on the post (Issue
 * #2428): it is reported once per version and set of reasons, and a held post
 * does not take the place of one that can be published. `mediaPort` is supplied
 * by the caller (`scripts/blog-scheduled-publish.ts`, the composition root,
 * per ADR-0011) — this file itself never imports `news_portal`.
 *
 * Issue #643 (epic `social_publishing`): `socialPublishingPort`, when
 * supplied by the caller, is invoked right after each individual post
 * publish succeeds — `SocialPublishingPort.onArticlePublished(...)` with
 * `trigger: "scheduled_published"`. Plain DB outbox-row writes inside the
 * SAME transaction as the publish `UPDATE` above (ADR-0006 compliant — no
 * external provider call happens here); optional and defaults to a no-op
 * so a deployment that never wires a social-publishing port (the default;
 * the composition root enables the real adapter only when
 * `SOCIAL_PUBLISHING_ENABLED` is on, ADR-0157) behaves exactly as before this
 * issue.
 */
/**
 * Per-run safety bound for the due-post selection (Issue #835 §6). The
 * previous query took `FOR UPDATE` on EVERY matching row with no `LIMIT`,
 * so a large backlog (job paused, a bulk campaign) locked and loaded the
 * whole set into one transaction and, worse, made a second concurrent runner
 * BLOCK on those locks. This bound + `FOR UPDATE SKIP LOCKED` (below) caps
 * the work/locks per run and lets a concurrent runner pick up a disjoint
 * batch instead of waiting. A backlog larger than this is finished on
 * subsequent scheduled runs (the job is periodic and idempotent) — reported
 * via `result.partial`, the same "partial this run, remainder next run"
 * convention `audit-log-purge.ts`/news-media reconciliation already use.
 * Ordered `scheduled_at ASC` so the longest-overdue posts publish first.
 */
export const SCHEDULED_PUBLISH_BATCH_LIMIT = 200;

/**
 * How many held posts a run checks again even when the batch above is full.
 * What the batch leaves unused is added to it (Issue #2428).
 */
export const HELD_RECHECK_SHARE = 50;

/**
 * How long a held post rests before it is checked again. Each check rewrites
 * its row, and the job may run every minute (Issue #2428). An edit of the post
 * ends the refusal, so a corrected post does not wait for this.
 */
export const HELD_RECHECK_INTERVAL_MS = 15 * 60 * 1000;

export type PublishDueScheduledPostsOptions = {
  now?: Date;
  correlationId?: string;
};

export type PublishDueScheduledPostsResult = {
  /** Published without a social job because of an outbound hold. */
  socialSkippedCount: number;
  publishedCount: number;
  publishedPostIds: string[];
  blockedCount: number;
  blockedPostIds: string[];
  /**
   * `true` when this run selected a full `SCHEDULED_PUBLISH_BATCH_LIMIT`
   * batch, i.e. there may be more due posts a later run will pick up. Posts
   * that were already held do not count: they stay due however often the job
   * runs. Callers
   * that must drain the whole backlog immediately can loop until this is
   * `false`; the periodic worker (`scripts/blog-scheduled-publish.ts`) does
   * not need to, since it runs again on a schedule.
   */
  partial: boolean;
};

type DuePostRow = {
  scheduled_at: Date;
  id: string;
  slug: string;
  locale: string;
  title: string;
  excerpt: string | null;
  content_json: Record<string, unknown>;
  content_text: string;
  featured_media_id: string | null;
  seo_image_media_id: string | null;
  meta_description: string | null;
  /** ADR-0100 canonical body, carried so the publish can snapshot it. */
  body_portable_text: PortableTextDocument;
  seo_title: string | null;
  canonical_url: string | null;
  author_tenant_user_id: string;
  version: number;
  schedule_held_rules: string[] | null;
  /** This version was refused by an earlier run. */
  already_held: boolean;
};

/** A scheduled post that the job refused in its current version. */
export type HeldSchedule = { heldAt: Date; ruleIds: string[] };

/**
 * Which of these posts the job holds back, and why. A refusal of an earlier
 * version is left out: the next run judges the post anew.
 */
export async function fetchHeldSchedules(
  tx: Bun.SQL,
  tenantId: string,
  postIds: readonly string[]
): Promise<Map<string, HeldSchedule>> {
  if (postIds.length === 0) return new Map();

  const rows = (await tx`
    SELECT id, schedule_held_at, schedule_held_rules
    FROM awcms_blog_posts
    WHERE tenant_id = ${tenantId}
      AND id = ANY(${tx.array([...postIds], "uuid")})
      AND status = 'scheduled'
      AND deleted_at IS NULL
      AND schedule_held_version = version
  `) as {
    id: string;
    schedule_held_at: Date;
    schedule_held_rules: string[];
  }[];

  return new Map(
    rows.map((row) => [
      row.id,
      { heldAt: row.schedule_held_at, ruleIds: row.schedule_held_rules }
    ])
  );
}

export async function publishDueScheduledPosts(
  sql: Bun.SQL,
  tenantId: string,
  mediaPort: MediaLibraryPort,
  options: PublishDueScheduledPostsOptions = {},
  socialPublishingPort?: SocialPublishingPort
): Promise<PublishDueScheduledPostsResult> {
  const now = options.now ?? new Date();
  const correlationId = options.correlationId;
  const recheckHeldBefore = new Date(now.getTime() - HELD_RECHECK_INTERVAL_MS);

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      // Two groups in one statement. First the posts whose current version was
      // never judged, with those that were refused before and then edited in
      // front. Then the held ones, the longest unchecked first: what held them,
      // such as an image or a setting, can be corrected without an edit of the
      // post. A held post that was checked a moment ago is left alone. Each
      // group has its own share, so neither waits for the other.
      const due = (await tx`
        WITH fresh AS (
          SELECT id, slug, locale, title, excerpt, content_json, content_text,
                 featured_media_id, seo_image_media_id, meta_description,
                 body_portable_text, seo_title, canonical_url,
                 author_tenant_user_id, version, schedule_held_rules,
                 scheduled_at, false AS already_held
          FROM awcms_blog_posts
          WHERE tenant_id = ${tenantId} AND status = 'scheduled'
            AND scheduled_at IS NOT NULL AND scheduled_at <= ${now}
            AND deleted_at IS NULL
            AND schedule_held_version IS DISTINCT FROM version
          ORDER BY schedule_held_at IS NULL, scheduled_at
          LIMIT ${SCHEDULED_PUBLISH_BATCH_LIMIT}
          FOR UPDATE SKIP LOCKED
        ), held AS (
          SELECT id, slug, locale, title, excerpt, content_json, content_text,
                 featured_media_id, seo_image_media_id, meta_description,
                 body_portable_text, seo_title, canonical_url,
                 author_tenant_user_id, version, schedule_held_rules,
                 scheduled_at, true AS already_held
          FROM awcms_blog_posts
          WHERE tenant_id = ${tenantId} AND status = 'scheduled'
            AND scheduled_at IS NOT NULL AND scheduled_at <= ${now}
            AND deleted_at IS NULL
            AND schedule_held_version = version
            AND schedule_held_at <= ${recheckHeldBefore}
          ORDER BY schedule_held_at, scheduled_at
          LIMIT ${SCHEDULED_PUBLISH_BATCH_LIMIT + HELD_RECHECK_SHARE}
                - (SELECT count(*) FROM fresh)
          FOR UPDATE SKIP LOCKED
        )
        SELECT * FROM fresh UNION ALL SELECT * FROM held
      `) as DuePostRow[];

      const partial =
        due.filter((post) => !post.already_held).length ===
        SCHEDULED_PUBLISH_BATCH_LIMIT;

      if (due.length === 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: "blog_content",
          action: "blog.post.scheduled_publish_skipped",
          resourceType: "blog_post",
          severity: "info",
          message: "Scheduled publish ran: no due posts to check.",
          correlationId
        });

        return {
          publishedCount: 0,
          publishedPostIds: [],
          blockedCount: 0,
          blockedPostIds: [],
          socialSkippedCount: 0,
          partial: false
        };
      }

      const blogSettings = await fetchBlogSettings(tx, tenantId);

      // One query for the whole batch, not one per post. The read side of this
      // relationship was batched long ago (`fetchPostTermIdsForPosts` — "three
      // round trips per page, not fifty-one"); this sweep was still asking per
      // post, which at the batch bound is two hundred round trips on the one
      // reserved `maintenance` connection the job holds for its duration. A
      // post with no assignments is absent from the map, not an error: the
      // checklist's term rule reads the count, and zero IS the count.
      const termIdsByPost = await fetchPostTermIdsForPosts(
        tx,
        tenantId,
        due.map((post) => post.id)
      );

      const checklistItems = due.map((post) => ({
        key: post.id,
        content: {
          title: post.title,
          slug: post.slug,
          excerpt: post.excerpt,
          metaDescription: post.meta_description,
          contentText: post.content_text,
          bodyPortableText: post.body_portable_text,
          contentJson: post.content_json,
          featuredMediaId: post.featured_media_id,
          seoImageMediaId: post.seo_image_media_id
        },
        termCount: (termIdsByPost.get(post.id) ?? []).length
      }));

      const evaluateChecklists = (
        items: readonly (typeof checklistItems)[number][]
      ) =>
        evaluateContentQualityChecklistForBatch(
          tx,
          tenantId,
          "post",
          items,
          mediaPort,
          blogSettings.contentQualityChecklistPolicy,
          {
            socialPreviewFallback: {
              tenantFallbackImageMediaId:
                blogSettings.socialPreviewFallbackImageMediaId,
              contentImageFallbackEnabled:
                blogSettings.socialPreviewContentImageFallbackEnabled
            }
          }
        );

      const firstPass = await evaluateChecklists(checklistItems);
      const candidates = checklistItems.filter(
        (item) => firstPass.get(item.key)!.passed
      );

      /**
       * TOCTOU mitigation (security-auditor Medium finding, PR #725): the
       * post rows themselves are protected by the batch's own `FOR UPDATE`
       * lock (above), but the R2 media objects they reference are NOT locked
       * — an editor could detach/invalidate the featured/gallery media
       * between the first evaluation and the `UPDATE` below. Re-evaluating
       * immediately before the write keeps that window at one query round
       * trip. It does not eliminate the race outright (that would need
       * locking the referenced media rows too, a bigger change touching the
       * shared `MediaLibraryPort` every read-only preview endpoint also
       * uses), but closes the realistic exposure at negligible cost.
       *
       * Batching made this window SMALLER, not larger, and that is the whole
       * reason the two passes are still two passes: the second pass re-reads
       * every candidate's media in one statement and the publish follows it
       * immediately, so the gap no longer grows with how far into the batch a
       * post happens to sit. Reusing the first pass's verdicts here would
       * have removed the mitigation entirely while looking like a tidy-up.
       */
      const secondPass = await evaluateChecklists(candidates);

      const publishedPosts: DuePostRow[] = [];
      const blocked: { id: string; rules: string[] }[] = [];
      const auditEvents: AuditEventInput[] = [];

      // Iterated in the order of the SELECT, so the audit trail reads in the
      // order the posts were judged.
      for (const post of due) {
        const checklist = secondPass.get(post.id) ?? firstPass.get(post.id)!;

        if (!checklist.passed) {
          const rules = checklist.blockers.map((blocker) => blocker.ruleId);
          blocked.push({ id: post.id, rules });

          // The same version, held for the same reasons: already reported.
          if (
            post.already_held &&
            post.schedule_held_rules?.join() === rules.join()
          ) {
            continue;
          }

          auditEvents.push({
            tenantId,
            moduleKey: "blog_content",
            action: "blog.post.scheduled_publish_blocked",
            resourceType: "blog_post",
            resourceId: post.id,
            severity: "warning",
            message: `Scheduled publish blocked by content quality checklist: ${post.slug}.`,
            attributes: { blockedRuleIds: rules },
            correlationId
          });

          log("warning", "blog-content.post.scheduled_publish_blocked", {
            correlationId,
            tenantId,
            moduleKey: "blog_content",
            postId: post.id,
            slug: post.slug
          });

          continue;
        }

        publishedPosts.push(post);

        auditEvents.push({
          tenantId,
          moduleKey: "blog_content",
          action: "blog.post.published",
          resourceType: "blog_post",
          resourceId: post.id,
          severity: "info",
          message: `Blog post published by scheduled publish: ${post.slug}.`,
          correlationId
        });
      }

      let socialSkippedCount = 0;
      const publishedPostIds = publishedPosts.map((post) => post.id);
      const blockedPostIds = blocked.map((post) => post.id);

      if (blocked.length > 0) {
        // Deliberately not `version` or `updated_at`, and no cache purge: the
        // article did not change, and an editor may have it open.
        await tx`
          UPDATE awcms_blog_posts AS post
          SET schedule_held_at = ${now},
              schedule_held_version = post.version,
              schedule_held_rules = held.rules
          FROM jsonb_to_recordset(${blocked}::jsonb) AS held(id uuid, rules text[])
          WHERE post.tenant_id = ${tenantId} AND post.id = held.id
        `;
      }

      if (publishedPostIds.length > 0) {
        await tx`
          UPDATE awcms_blog_posts
          SET status = 'published',
              published_at = COALESCE(published_at, ${now}),
              scheduled_at = NULL,
              schedule_held_at = NULL,
              schedule_held_version = NULL,
              schedule_held_rules = NULL,
              version = version + 1,
              updated_at = ${now}
          WHERE tenant_id = ${tenantId}
            AND id = ANY(${tx.array(publishedPostIds, "uuid")})
        `;

        // A scheduled publish is still a PUBLISH: snapshot the content a reader
        // will actually see, in the same transaction as the transition (the
        // manual publish routes do the same). There is no human actor for a
        // background job, but `created_by_tenant_user_id` is NOT NULL, so each
        // revision is attributed to the post's own author. ONE batched
        // statement for the run, not one per post, so the sweep keeps its flat
        // query budget (`scheduled-publish-budget.integration.test.ts`).
        await createBlogRevisions(
          tx,
          tenantId,
          "post",
          publishedPosts.map((post) => ({
            resourceId: post.id,
            createdByTenantUserId: post.author_tenant_user_id,
            snapshot: {
              title: post.title,
              contentJson: post.content_json,
              contentText: post.content_text,
              bodyPortableText: post.body_portable_text,
              excerpt: post.excerpt,
              seoTitle: post.seo_title,
              metaDescription: post.meta_description,
              canonicalUrl: post.canonical_url,
              status: "published"
            },
            changeNote: "Published by scheduled publish."
          })),
          correlationId
        );

        // AFTER the write, not while classifying: a log line saying a post
        // published is a claim about a statement that ran. Emitting it during
        // classification would report every candidate as published even when
        // the `UPDATE` below it threw.
        for (const post of publishedPosts) {
          log("info", "blog-content.post.published", {
            correlationId,
            tenantId,
            moduleKey: "blog_content",
            postId: post.id,
            slug: post.slug,
            trigger: "scheduled_publish"
          });
        }

        // ADR-0042: invalidate this tenant's cached blog surfaces in the SAME
        // transaction as the publish, so a rolled-back publish leaves no stray
        // purge and a committed one can never lose its invalidation. No-op when
        // the edge cache is disabled. ONE enqueue for the batch: the scope is
        // the tenant's `blog_content` surfaces, so enqueueing it per post
        // produced identical duplicate rows for the purge worker to collapse.
        await enqueueModuleContentPurge(
          tx,
          tenantId,
          "blog_content",
          "blog.post.published"
        );

        if (socialPublishingPort) {
          // Per article by contract — `onArticlePublished` takes one. Kept
          // after the publish `UPDATE`, as before, so a port that reads the
          // row back sees it published.
          // A restored database (Issue #2437): an article that was due before
          // the restore may have been posted already, so no job is made for it.
          // A person can still publish it.
          const hold = await readOutboundHold(tx);

          for (const post of publishedPosts) {
            if (
              hold.held &&
              (hold.since === null || post.scheduled_at < hold.since)
            ) {
              socialSkippedCount += 1;
              continue;
            }

            await socialPublishingPort.onArticlePublished(
              tx,
              tenantId,
              {
                articleId: post.id,
                title: post.title,
                slug: post.slug,
                locale: post.locale,
                excerpt: post.excerpt,
                featuredMediaId: post.featured_media_id,
                trigger: "scheduled_published"
              },
              correlationId
            );
          }
        }
      }

      // The per-post rows and the run summary in ONE statement, the summary
      // last so the trail reads in the order the sweep decided things.
      auditEvents.push({
        tenantId,
        moduleKey: "blog_content",
        action: "blog.post.scheduled_publish_executed",
        resourceType: "blog_post",
        severity: "info",
        message: `Scheduled publish ran: ${publishedPostIds.length} post(s) published, ${blockedPostIds.length} blocked.`,
        attributes: {
          publishedCount: publishedPostIds.length,
          blockedCount: blockedPostIds.length,
          socialSkippedCount
        },
        correlationId
      });

      await recordAuditEvents(tx, auditEvents);

      return {
        publishedCount: publishedPostIds.length,
        publishedPostIds,
        blockedCount: blockedPostIds.length,
        blockedPostIds,
        socialSkippedCount,
        partial
      };
    },
    { workClass: "maintenance" }
  );
}

/** Same per-run bound and the same reasoning as `SCHEDULED_PUBLISH_BATCH_LIMIT`. */
export const SCHEDULED_UNPUBLISH_BATCH_LIMIT = 200;

export type UnpublishDuePostsResult = {
  unpublishedCount: number;
  unpublishedPostIds: string[];
  /** `true` when this run filled the batch; the remainder is finished on the next run. */
  partial: boolean;
};

type DueUnpublishRow = {
  id: string;
  slug: string;
};

/**
 * Scheduled UNPUBLISHING (Issue #591) — the other half of `scheduled_at`.
 *
 * A post becomes due when `status = 'published' AND unpublish_at <= now()`, and
 * the transition is to `archived` rather than `draft`. That choice is not
 * cosmetic: `draft` says "unfinished work", and an embargoed article that ran
 * its course is the opposite — it was finished, it was live, and it is now
 * withdrawn. `archived` is also the status every public read path already
 * excludes, so nothing downstream needs a new case.
 *
 * ## Why this lives in the SAME job, not a second cron entry
 *
 * Two job descriptors mean two schedules, and two schedules drift: an operator
 * disables one, or a container ships with only one crontab line, and posts
 * publish forever while nothing ever withdraws them. That failure is invisible
 * — the site looks like it is working. One command doing both sweeps cannot
 * half-run.
 *
 * ## What it deliberately does NOT do
 *
 * No content quality checklist. The publish sweep gates on it because
 * publishing exposes content to readers and the checklist is what stands
 * between a reader and a broken article. Withdrawing content exposes nobody,
 * and a checklist that could BLOCK a withdrawal would hold an expired embargo
 * open on the strength of a missing alt text — the exact inversion of what the
 * gate is for.
 *
 * Idempotent by construction: the `WHERE` matches only `published` rows, so a
 * re-run finds the already-archived post gone from the batch. Nothing is
 * written twice and no audit event is duplicated.
 */
export async function unpublishDuePosts(
  sql: Bun.SQL,
  tenantId: string,
  options: PublishDueScheduledPostsOptions = {}
): Promise<UnpublishDuePostsResult> {
  const now = options.now ?? new Date();
  const correlationId = options.correlationId;

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const due = (await tx`
        SELECT id, slug
        FROM awcms_blog_posts
        WHERE tenant_id = ${tenantId} AND status = 'published'
          AND unpublish_at IS NOT NULL AND unpublish_at <= ${now}
          AND deleted_at IS NULL
        ORDER BY unpublish_at ASC
        LIMIT ${SCHEDULED_UNPUBLISH_BATCH_LIMIT}
        FOR UPDATE SKIP LOCKED
      `) as DueUnpublishRow[];

      const partial = due.length === SCHEDULED_UNPUBLISH_BATCH_LIMIT;
      const unpublishedPostIds = due.map((post) => post.id);
      const auditEvents: AuditEventInput[] = [];

      if (unpublishedPostIds.length > 0) {
        // One `UPDATE` and one audit `INSERT` for the batch, not two
        // statements per post. Nothing here is per-post CONDITIONAL — every
        // due row is archived, the checklist deliberately does not run (see
        // above) — so the per-post loop was only ever a way of writing the
        // same two statements two hundred times.
        //
        // `unpublish_at` is deliberately LEFT SET rather than nulled the way
        // `scheduled_at` is cleared on publish. The two are not symmetric:
        // `scheduled_at` describes an intent that has been carried out and
        // would re-fire if kept, whereas `unpublish_at` is the RECORD of why
        // this post is archived — clearing it would erase the only trace
        // distinguishing "withdrawn on schedule" from "an editor archived
        // it", and the CHECK keeps it consistent if the post is ever
        // republished with a new window.
        await tx`
          UPDATE awcms_blog_posts
          SET status = 'archived',
              version = version + 1,
              updated_at = ${now}
          WHERE tenant_id = ${tenantId}
            AND id = ANY(${tx.array(unpublishedPostIds, "uuid")})
        `;

        for (const post of due) {
          auditEvents.push({
            tenantId,
            moduleKey: "blog_content",
            action: "blog.post.unpublished",
            resourceType: "blog_post",
            resourceId: post.id,
            // `warning`, not `info`: content LEAVING the public surface
            // without a human in the loop is the kind of event an operator
            // should be able to find when a reader asks where an article went.
            severity: "warning",
            message: `Blog post unpublished by schedule: ${post.slug}.`,
            correlationId
          });

          log("info", "blog-content.post.unpublished", {
            correlationId,
            tenantId,
            moduleKey: "blog_content",
            postId: post.id,
            slug: post.slug,
            trigger: "scheduled_unpublish"
          });
        }

        // ADR-0042 — same transaction as the transition, so a rollback leaves
        // no stray purge and a commit cannot lose its invalidation. This is the
        // half that matters most: a withdrawn article still sitting in the edge
        // cache is the withdrawal not happening.
        await enqueueModuleContentPurge(
          tx,
          tenantId,
          "blog_content",
          "blog.post.unpublished"
        );
      }

      auditEvents.push({
        tenantId,
        moduleKey: "blog_content",
        action: "blog.post.scheduled_unpublish_executed",
        resourceType: "blog_post",
        severity: "info",
        message: `Scheduled unpublish ran: ${unpublishedPostIds.length} post(s) withdrawn.`,
        attributes: { unpublishedCount: unpublishedPostIds.length },
        correlationId
      });

      await recordAuditEvents(tx, auditEvents);

      return {
        unpublishedCount: unpublishedPostIds.length,
        unpublishedPostIds,
        partial
      };
    },
    { workClass: "maintenance" }
  );
}
