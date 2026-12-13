/**
 * Application-layer orchestration for Issue #649's full SEO/social preview
 * metadata on a public post detail page — the single place that bulk-
 * resolves every candidate media object id (featured image, explicit SEO
 * image override, gallery images, video thumbnails, tenant fallback social
 * image) in ONE `MediaLibraryPort.resolveMediaReferences` call, picks the
 * winning social preview image via the pure priority chain
 * (`social-preview-image-resolution.ts`), and builds the `NewsArticle`
 * JSON-LD object. Shared by BOTH public post detail routes (`/news/[slug].ts`,
 * `/blog/[tenantCode]/[slug].ts`) so they can never silently diverge on how
 * the image/robots/structured-data metadata is derived — same "one
 * orchestration function, route only wires I/O" convention
 * `content-quality-checklist-gate.ts` and `news-media-reference-gate.ts`
 * already established for this epic.
 */
import type {
  MediaLibraryPort,
  ResolvedMediaReferenceDTO
} from "../../_shared/ports/media-library-port";
import type { PublicBlogPostDetail } from "./public-blog-directory";
import { fetchPublicPostTaxonomyTerms } from "./public-blog-directory";
import type { BlogSettingsView } from "./blog-settings-directory";
import { collectBlogBodyMediaObjectIds } from "../domain/blog-body-rendering";
import {
  resolveSocialPreviewImageSourceId,
  type SocialPreviewImageCandidates
} from "../domain/social-preview-image-resolution";
import {
  deriveArticleSectionAndTags,
  resolveOgImageUrl,
  resolveRobotsMetaContent
} from "../domain/seo-rendering";
import { buildNewsArticleJsonLd } from "../domain/structured-data-rendering";

export type NewsArticleSeoMetadataInput = {
  post: PublicBlogPostDetail;
  tenantName: string;
  /** Already-resolved via `resolveCanonicalUrl` — `null` means JSON-LD is omitted entirely (`mainEntityOfPage`/`@id` requires a real URL). */
  canonicalUrl: string | null;
  /** Already-resolved via `resolveSeoTitle` — used as JSON-LD `headline`. */
  seoTitle: string;
  /** Already-resolved via `resolveMetaDescription` — used as JSON-LD `description`. */
  metaDescription: string;
  /**
   * ADR-0109 — the author's OPT-IN byline, already resolved by the caller
   * through `identity_access`'s own service, or `null` for "no byline".
   *
   * Resolved by the CALLER for the same reason `canonicalUrl` and `seoTitle`
   * are: this builder composes already-decided values, and the one decision
   * here — whether an individual is named at all — belongs to the route that
   * knows whether it is rendering a public page or an editor's preview.
   */
  authorByline?: string | null;
};

export type NewsArticleSeoMetadata = {
  /** `mediaObjectId -> publicUrl`, for `renderBlogBodyHtml`'s gallery/video-thumbnail rendering — same map shape every existing caller already builds, now built once here instead of per-route. */
  resolvedGalleryUrls: ReadonlyMap<string, string>;
  ogImageUrl: string | null;
  ogImageAlt: string | null;
  ogImageMimeType: string | null;
  ogImageWidth: number | null;
  ogImageHeight: number | null;
  robotsContent: string;
  articleSection: string | null;
  articleTags: string[];
  /** `null` when `canonicalUrl` was `null` — no safe `mainEntityOfPage` to point at. */
  structuredDataJsonLd: Record<string, unknown> | null;
};

export async function buildNewsArticleSeoMetadata(
  tx: Bun.SQL,
  tenantId: string,
  mediaPort: MediaLibraryPort,
  blogSettings: BlogSettingsView,
  input: NewsArticleSeoMetadataInput
): Promise<NewsArticleSeoMetadata> {
  // Issue #624 — collected from BOTH body shapes, ordered by the one that will
  // actually render. Reading `contentJson` alone would drop an image that exists
  // only in the canonical Portable Text body, and would order the social-preview
  // "first image in content" fallback by a body the reader never sees.
  const {
    galleryImageMediaObjectIds: galleryMediaObjectIds,
    videoThumbnailMediaObjectIds
  } = collectBlogBodyMediaObjectIds(input.post);

  const candidateIds = new Set<string>();
  if (input.post.featuredMediaId) {
    candidateIds.add(input.post.featuredMediaId);
  }
  if (input.post.seoImageMediaId) {
    candidateIds.add(input.post.seoImageMediaId);
  }
  for (const id of galleryMediaObjectIds) {
    candidateIds.add(id);
  }
  for (const id of videoThumbnailMediaObjectIds) {
    candidateIds.add(id);
  }
  if (blogSettings.socialPreviewFallbackImageMediaId) {
    candidateIds.add(blogSettings.socialPreviewFallbackImageMediaId);
  }

  const resolvedMedia = await mediaPort.resolveMediaReferences(tx, tenantId, [
    ...candidateIds
  ]);

  const resolvedGalleryUrls = new Map(
    [...resolvedMedia].map(([id, media]) => [id, media.publicUrl])
  );

  const socialPreviewCandidates: SocialPreviewImageCandidates = {
    explicitSocialImageMediaId: input.post.seoImageMediaId,
    featuredMediaId: input.post.featuredMediaId,
    // Priority tier #3 ("first verified R2 image in content") deliberately
    // considers only gallery-block images, never `video_news` block
    // thumbnails — `videoThumbnailMediaObjectIds` is bulk-resolved above
    // for `resolvedGalleryUrls` (the video thumbnail `<img>` itself needs
    // it) but is intentionally excluded here: a video thumbnail is a
    // still frame representing embedded video, not an editorial photo, so
    // using it as the article's own social/SEO preview image would be a
    // scope expansion beyond the issue's "image in content" wording, not
    // an oversight.
    contentImageMediaIds: blogSettings.socialPreviewContentImageFallbackEnabled
      ? galleryMediaObjectIds
      : [],
    tenantFallbackImageMediaId: blogSettings.socialPreviewFallbackImageMediaId
  };

  const socialPreviewMediaId = resolveSocialPreviewImageSourceId(
    socialPreviewCandidates,
    new Set(resolvedMedia.keys())
  );
  const socialPreviewMedia = socialPreviewMediaId
    ? (resolvedMedia.get(socialPreviewMediaId) ?? null)
    : null;

  const ogImageUrl = resolveOgImageUrl(socialPreviewMedia?.publicUrl ?? null);
  const robotsContent = resolveRobotsMetaContent(input.post.visibility);

  const terms = await fetchPublicPostTaxonomyTerms(tx, tenantId, input.post.id);
  const { section, tags } = deriveArticleSectionAndTags(terms);

  let structuredDataJsonLd: Record<string, unknown> | null = null;

  if (input.canonicalUrl) {
    // Best-effort publisher logo: reuse the tenant fallback social image if
    // it resolved safely — this repo has no dedicated "tenant logo" concept,
    // so a JSON-LD `publisher.logo` is omitted (not fabricated from an
    // unverified source) when no fallback image is configured/resolved.
    const fallbackLogoMedia = blogSettings.socialPreviewFallbackImageMediaId
      ? (resolvedMedia.get(blogSettings.socialPreviewFallbackImageMediaId) ??
        null)
      : null;

    structuredDataJsonLd = buildNewsArticleJsonLd({
      headline: input.seoTitle,
      description: input.metaDescription,
      canonicalUrl: input.canonicalUrl,
      image: ogImageUrl
        ? {
            url: ogImageUrl,
            width: socialPreviewMedia?.width ?? null,
            height: socialPreviewMedia?.height ?? null
          }
        : null,
      datePublished: input.post.publishedAt,
      dateModified: input.post.updatedAt,
      authorName: input.tenantName,
      authorByline: input.authorByline ?? null,
      publisherName: input.tenantName,
      publisherLogoUrl: fallbackLogoMedia
        ? resolveOgImageUrl(fallbackLogoMedia.publicUrl)
        : null,
      articleSection: section,
      tags
    });
  }

  return {
    resolvedGalleryUrls,
    ogImageUrl,
    ogImageAlt: socialPreviewMedia?.altText ?? null,
    ogImageMimeType: socialPreviewMedia?.mimeType ?? null,
    ogImageWidth: socialPreviewMedia?.width ?? null,
    ogImageHeight: socialPreviewMedia?.height ?? null,
    robotsContent,
    articleSection: section,
    articleTags: tags,
    structuredDataJsonLd
  };
}

export type ResolvedNewsArticlePreviewImage = {
  url: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  sizeBytes: number | null;
  altText: string | null;
};

/**
 * Lighter-weight sibling of `buildNewsArticleSeoMetadata`, for RSS/sitemap
 * rendering (Issue #649 — "RSS and sitemap/news sitemap should use...
 * verified R2 preview images where applicable"): resolves ONLY the winning
 * social preview image (same priority chain, same R2-verification
 * primitive), without also fetching taxonomy terms or building JSON-LD —
 * neither is needed for an RSS `<enclosure>`/sitemap `<image:image>` entry.
 *
 * Resolves the media of ALL `posts` with ONE `MediaLibraryPort.
 * resolveMediaReferences` call (Issue #1981): the candidate ids of every post
 * (featured, SEO image, gallery, tenant fallback) are united, resolved once,
 * and the winner is then picked per post from that shared result. Before, a
 * feed of `FEED_ITEM_LIMIT` (50) posts made 50 sequential media queries inside
 * one transaction. The result is aligned with `posts` (same index), and each
 * entry is exactly what the single-post form returns for that post.
 */
export async function resolveNewsArticlePreviewImages(
  tx: Bun.SQL,
  tenantId: string,
  mediaPort: MediaLibraryPort,
  blogSettings: BlogSettingsView,
  posts: readonly PublicBlogPostDetail[]
): Promise<(ResolvedNewsArticlePreviewImage | null)[]> {
  if (posts.length === 0) {
    return [];
  }

  const perPost = posts.map((post) => {
    const { galleryImageMediaObjectIds: galleryMediaObjectIds } =
      collectBlogBodyMediaObjectIds(post);
    const candidateIds = new Set<string>();

    if (post.featuredMediaId) {
      candidateIds.add(post.featuredMediaId);
    }
    if (post.seoImageMediaId) {
      candidateIds.add(post.seoImageMediaId);
    }
    for (const id of galleryMediaObjectIds) {
      candidateIds.add(id);
    }
    if (blogSettings.socialPreviewFallbackImageMediaId) {
      candidateIds.add(blogSettings.socialPreviewFallbackImageMediaId);
    }

    return { post, galleryMediaObjectIds, candidateIds };
  });

  const allCandidateIds = new Set<string>();
  for (const { candidateIds } of perPost) {
    for (const id of candidateIds) {
      allCandidateIds.add(id);
    }
  }

  const resolvedMedia =
    allCandidateIds.size === 0
      ? new Map<string, ResolvedMediaReferenceDTO>()
      : await mediaPort.resolveMediaReferences(tx, tenantId, [
          ...allCandidateIds
        ]);
  const resolvedIds = new Set(resolvedMedia.keys());

  return perPost.map(({ post, galleryMediaObjectIds }) => {
    const chosenId = resolveSocialPreviewImageSourceId(
      {
        explicitSocialImageMediaId: post.seoImageMediaId,
        featuredMediaId: post.featuredMediaId,
        // Gallery images only, never video_news thumbnails — same deliberate
        // scope decision as `buildNewsArticleSeoMetadata` above, see its
        // comment for the full reasoning.
        contentImageMediaIds:
          blogSettings.socialPreviewContentImageFallbackEnabled
            ? galleryMediaObjectIds
            : [],
        tenantFallbackImageMediaId:
          blogSettings.socialPreviewFallbackImageMediaId
      },
      resolvedIds
    );

    const media = chosenId ? (resolvedMedia.get(chosenId) ?? null) : null;
    const url = media ? resolveOgImageUrl(media.publicUrl) : null;

    if (!media || !url) {
      return null;
    }

    return {
      url,
      mimeType: media.mimeType,
      width: media.width,
      height: media.height,
      sizeBytes: media.sizeBytes,
      altText: media.altText
    };
  });
}

/** Single-post form of {@link resolveNewsArticlePreviewImages}. */
export async function resolveNewsArticlePreviewImage(
  tx: Bun.SQL,
  tenantId: string,
  mediaPort: MediaLibraryPort,
  blogSettings: BlogSettingsView,
  post: PublicBlogPostDetail
): Promise<ResolvedNewsArticlePreviewImage | null> {
  const [image] = await resolveNewsArticlePreviewImages(
    tx,
    tenantId,
    mediaPort,
    blogSettings,
    [post]
  );

  return image ?? null;
}
