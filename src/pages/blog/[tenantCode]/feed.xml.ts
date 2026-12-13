import type { APIRoute } from "astro";

import { getDatabaseClient } from "../../../lib/database/client";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { resolvePublicTenantByCode } from "../../../lib/tenant/public-tenant-resolver";
import { escapeXmlText } from "../../../lib/html/escape";
import { resolveRequestOrigin } from "../../../lib/http/site-origin";
import { DEFAULT_LOCALE } from "../../../lib/i18n/locales";
import { coerceLocale } from "../../../lib/i18n/negotiate";
import { withPublicLocalePrefix } from "../../../lib/i18n/public-locale-path";
import {
  notFoundXmlResponse,
  serverErrorXmlResponse,
  readDatabaseBusyRetryAfter
} from "../../../lib/html/error-responses";
import { log } from "../../../lib/logging/logger";
import { listPublicBlogPostsForFeed } from "../../../modules/blog-content/application/public-blog-directory";
import { fetchBlogSettings } from "../../../modules/blog-content/application/blog-settings-directory";
import { isLegacyTenantRouteEnabled } from "../../../modules/blog-content/application/public-route-settings";
import { resolveNewsArticlePreviewImages } from "../../../modules/blog-content/application/news-article-seo-metadata";
import { mediaLibraryPortAdapter } from "../../../modules/media-library/application/media-library-port-adapter";
import { resolveMetaDescription } from "../../../modules/blog-content/domain/seo-rendering";
import { publishEdgeCacheTenant } from "../../../lib/edge-cache/publish-tenant";

/**
 * `GET /blog/{tenantCode}/feed.xml` (Issue #540) — RSS 2.0, only
 * `published`+`public` posts (same predicate as the index/sitemap, doc
 * issue #540 §RSS Requirements: excludes unlisted/private/archived/
 * scheduled-future/draft/review/deleted). Hand-built XML string (no RSS
 * library dependency — Bun-only, AGENTS.md rule 14), escaped through
 * `escapeXmlText`.
 *
 * NOT `escapeHtml`, and the comment that used to sit here said otherwise: "XML
 * and HTML share the same five entity escapes". They do — and that is not the
 * whole difference. XML 1.0 forbids most C0 control characters ANYWHERE in a
 * document, including as a numeric reference, while HTML merely discourages
 * them. `validateTitleField` checks a post title's LENGTH and nothing else, and
 * there is no write-side stripping, so one stray control character in a title
 * made this entire channel non-well-formed and every reader rejected it — not
 * the one item, the feed. ADR-0038 named `escapeXmlText` for exactly this; it
 * was applied to the `seo_distribution` serializers, which answer 404 in
 * production, and not to this route, which answers 200 (finding A6). Issue #543 §Settings Page adds `rssEnabled` — a tenant
 * that has turned the feed off gets the same 404 shape as an unknown
 * tenant/post (no distinguishable signal for a disabled vs. nonexistent
 * feed). Issue #564 adds the same generic 404 when the tenant's
 * `legacyTenantRouteEnabled` setting is `false`.
 */
export const GET: APIRoute = async ({ locals, params, request, url }) => {
  const tenantCode = params.tenantCode;

  if (!tenantCode) {
    return notFoundXmlResponse();
  }

  try {
    const sql = getDatabaseClient();
    const tenant = await resolvePublicTenantByCode(sql, tenantCode);

    if (!tenant) {
      return notFoundXmlResponse();
    }

    return await withTenantOrThrow(sql, tenant.tenantId, async (tx) => {
      if (!(await isLegacyTenantRouteEnabled(tx, tenant.tenantId))) {
        return notFoundXmlResponse();
      }

      const settings = await fetchBlogSettings(tx, tenant.tenantId);

      if (!settings.rssEnabled) {
        return notFoundXmlResponse();
      }

      const posts = await listPublicBlogPostsForFeed(tx, tenant.tenantId);
      // ADR-0098 — feed item links point at the canonical (prefixed) document,
      // for the same reason the sitemap does. The feed URL itself stays bare:
      // it already carries its locale as an allow-listed `?locale=` parameter,
      // and moving it would break every existing subscription.
      const feedLocale = coerceLocale(tenant.defaultLocale) ?? DEFAULT_LOCALE;
      const channelLink = `${resolveRequestOrigin(url, request)}${withPublicLocalePrefix(`/blog/${tenantCode}`, feedLocale)}`;

      // Issue #1981 — one bulk media resolution for the whole feed (it was one
      // query per post, up to FEED_ITEM_LIMIT, held inside this transaction).
      const previewImages = await resolveNewsArticlePreviewImages(
        tx,
        tenant.tenantId,
        mediaLibraryPortAdapter,
        settings,
        posts
      );
      const itemParts: string[] = [];
      for (const [index, post] of posts.entries()) {
        const link = `${channelLink}/${post.slug}`;
        const description = resolveMetaDescription(post);
        const previewImage = previewImages[index] ?? null;
        const enclosure = previewImage
          ? `<enclosure url="${escapeXmlText(previewImage.url)}" length="${previewImage.sizeBytes ?? 0}" type="${escapeXmlText(previewImage.mimeType)}" />`
          : "";

        itemParts.push(`<item>
<title>${escapeXmlText(post.title)}</title>
<link>${escapeXmlText(link)}</link>
<guid isPermaLink="true">${escapeXmlText(link)}</guid>
<pubDate>${post.publishedAt.toUTCString()}</pubDate>
<description>${escapeXmlText(description)}</description>
${enclosure}
</item>`);
      }

      const items = itemParts.join("\n");

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
<title>${escapeXmlText(tenant.tenantName)} Blog</title>
<link>${escapeXmlText(channelLink)}</link>
<description>Latest posts from ${escapeXmlText(tenant.tenantName)}.</description>
<language>${escapeXmlText(tenant.defaultLocale)}</language>
${items}
</channel>
</rss>`;

      // Finding B3 — publish the tenant this response belongs to, so middleware
      // does not repeat the `awcms_tenants` lookup this route already made on
      // every cache MISS. `discovery-route.ts:145` is the working precedent.
      //
      // HERE and not earlier, which is the rule `publish-tenant.ts` states: a
      // 404 is a cacheable status, so publishing before the missing-resource
      // branch would annotate that 404 differently from the unknown-tenant one
      // and answer "is this tenant code live?" from a single request. Every
      // `return notFound…` above is therefore left unpublished, and this sits
      // immediately before the only response that serves the resource.
      publishEdgeCacheTenant(locals, tenant.tenantId);

      return new Response(xml, {
        status: 200,
        headers: { "content-type": "application/rss+xml; charset=utf-8" }
      });
    });
  } catch (error) {
    log(
      readDatabaseBusyRetryAfter(error) === null ? "error" : "warning",
      "public_blog.feed.failed",
      {
        tenantCode,
        error: error instanceof Error ? error.message : String(error)
      }
    );
    return serverErrorXmlResponse(error);
  }
};
