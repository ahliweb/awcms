/**
 * Translated labels for `BlogContentStatus`/`BlogContentVisibility` (Issue
 * #861, item 4 of #854).
 *
 * `BlogContentStatus` is rendered on TWO admin screens —
 * `src/pages/admin/blog.astro` (posts) and `src/pages/admin/blog-pages.astro`
 * (pages, via the `BlogPageStatus` subset) — so its label map lives here once
 * rather than being duplicated per screen, per the design decision recorded on
 * #861: the SAME enum on 2+ screens gets ONE shared helper.
 *
 * Both `Record`s are keyed by the full domain union, so a new
 * `BlogContentStatus`/`BlogContentVisibility` member fails typecheck here
 * until it is given a label — the exhaustiveness the issue asks for.
 */
import type { Translator } from "../catalog";
import {
  isBlogContentStatus,
  type BlogContentStatus,
  type BlogContentVisibility
} from "../../../modules/blog-content/domain/post-status";
import type { ChecklistRuleId } from "../../../modules/blog-content/domain/content-quality-checklist";
import type { TaxonomyType } from "../../../modules/blog-content/domain/taxonomy-policy";
import type {
  AdContentClass,
  AdRotationMode,
  AdTargetType
} from "../../../modules/blog-content/domain/ad-placement-policy";
import type { HomepageSectionType } from "../../../modules/blog-content/domain/homepage-section-policy";
import type { PageType } from "../../../modules/blog-content/domain/page-type";
import type { PortableTextBlockStyle } from "../../../modules/blog-content/domain/portable-text";
import type { WidgetPosition } from "../../../modules/blog-content/domain/widget-policy";

/**
 * Accepts a plain `string` (not just `BlogContentStatus`) because
 * `blog_revisions.status` — a point-in-time snapshot of the post's status —
 * is stored and typed as `string`, not the narrowed union. An unrecognised
 * value (there should never be one) falls back to the raw text rather than
 * throwing or rendering blank.
 */
export function blogContentStatusLabel(
  t: Translator["t"],
  status: BlogContentStatus | string
): string {
  if (!isBlogContentStatus(status)) return status;

  const LABELS: Record<BlogContentStatus, string> = {
    draft: t("Draft"),
    review: t("In review"),
    scheduled: t("Scheduled"),
    published: t("Published"),
    archived: t("Archived")
  };

  return LABELS[status];
}

export function blogContentVisibilityLabel(
  t: Translator["t"],
  visibility: BlogContentVisibility
): string {
  const LABELS: Record<BlogContentVisibility, string> = {
    public: t("Public"),
    private: t("Private"),
    unlisted: t("Unlisted")
  };

  return LABELS[visibility] ?? visibility;
}

/**
 * One heading per vocabulary for the article form's term picker. A browser
 * script draws that picker and cannot translate, so the page renders these into
 * `data-msg-<type>` attributes (Issue #2223).
 */
export function blogTaxonomyHeadings(
  t: Translator["t"]
): Record<TaxonomyType, string> {
  return {
    category: t("Categories"),
    tag: t("Tags"),
    channel: t("Channels"),
    topic: t("Topics")
  };
}

/**
 * The words of the blog option lists that used to show their stored value
 * (Issue #2247). Each `Record` is keyed by the domain union, so a new member
 * fails typecheck here until it has a label.
 */
export function blogPageTypeLabel(t: Translator["t"], value: PageType): string {
  const LABELS: Record<PageType, string> = {
    standard: t("Standard"),
    landing: t("Landing page"),
    legal: t("Legal"),
    system: t("System")
  };

  return LABELS[value];
}

export function blogAdRotationModeLabel(
  t: Translator["t"],
  value: AdRotationMode
): string {
  const LABELS: Record<AdRotationMode, string> = {
    latest: t("Latest first"),
    priority: t("By priority"),
    random_safe: t("Random"),
    weighted: t("Weighted")
  };

  return LABELS[value];
}

export function blogAdContentClassLabel(
  t: Translator["t"],
  value: AdContentClass
): string {
  const LABELS: Record<AdContentClass, string> = {
    standard: t("Standard"),
    advertorial: t("Advertorial"),
    sponsored: t("Sponsored")
  };

  return LABELS[value];
}

export function blogAdTargetTypeLabel(
  t: Translator["t"],
  value: AdTargetType
): string {
  const LABELS: Record<AdTargetType, string> = {
    global: t("Whole site"),
    widget: t("Widget"),
    post: t("Post"),
    page: t("Page")
  };

  return LABELS[value];
}

export function homepageSectionTypeLabel(
  t: Translator["t"],
  value: HomepageSectionType
): string {
  const LABELS: Record<HomepageSectionType, string> = {
    headline: t("Headline"),
    latest_posts: t("Latest posts"),
    featured_posts: t("Featured posts"),
    editor_picks: t("Editor's picks"),
    category_grid: t("Category grid"),
    gallery_block: t("Gallery")
  };

  return LABELS[value];
}

export function widgetPositionLabel(
  t: Translator["t"],
  value: WidgetPosition
): string {
  const LABELS: Record<WidgetPosition, string> = {
    header: t("Header"),
    sidebar: t("Sidebar"),
    footer: t("Footer"),
    content_before: t("Before the content"),
    content_after: t("After the content")
  };

  return LABELS[value];
}

export function portableTextStyleLabel(
  t: Translator["t"],
  value: PortableTextBlockStyle
): string {
  if (value === "normal") return t("Normal text");
  if (value === "blockquote") return t("Quote");

  return t("Heading {level}", { level: value.slice(1) });
}

/**
 * What keeps an article from being published, one text per rule of the content
 * quality checklist (Issue #2428). The code is stored, so a rule that no longer
 * exists shows its code.
 */
export function checklistBlockerLabel(
  t: Translator["t"],
  ruleId: string
): string {
  const LABELS: Record<ChecklistRuleId, string> = {
    title_present: t("The title is missing"),
    slug_valid: t("The slug is not valid"),
    unsafe_html_rejected: t("The content holds HTML that is not allowed"),
    excerpt_present: t("The excerpt is missing"),
    meta_description_present: t("The meta description is missing"),
    taxonomy_exists: t("No category or tag is chosen"),
    scheduled_publish_time_valid: t("The scheduled time is not in the future"),
    featured_image_exists: t("The featured image is missing"),
    featured_image_verified_r2: t(
      "The featured image is not a verified image of the media library"
    ),
    featured_image_alt_text: t("The featured image has no alternative text"),
    featured_image_dimensions: t(
      "The width and height of the featured image are not known"
    ),
    featured_image_mime_allowed: t(
      "The file type of the featured image is not allowed"
    ),
    featured_image_size_within_policy: t(
      "The file size of the featured image is not known"
    ),
    og_image_trusted: t(
      "The featured image cannot be used when the article is shared"
    ),
    no_local_image_path: t("An image in the content uses a local file path"),
    no_external_image_url: t(
      "An image in the content is linked by address instead of chosen from the media library"
    ),
    gallery_images_verified: t(
      "An image in the content is not a verified image of the media library"
    ),
    social_preview_image_ready: t("There is no image for sharing the article"),
    social_preview_image_alt_text: t(
      "The image for sharing the article has no alternative text"
    )
  };

  return LABELS[ruleId as ChecklistRuleId] ?? ruleId;
}
