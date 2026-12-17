/**
 * The lifecycle descriptor keys the manual purge endpoints ask the legal-hold
 * guard about (Issue #2107).
 *
 * - `BLOG_INSTITUTIONS_LIFECYCLE_KEY` is the REGISTERED descriptor of
 *   `awcms_blog_institutions` (`module.ts` `dataLifecycle`), so an operator can
 *   scope a hold to it as well as hold the whole tenant.
 * - `BLOG_POSTS_LIFECYCLE_KEY` and `BLOG_PAGES_LIFECYCLE_KEY` are REGISTERED
 *   descriptors too (Issue #2127; `module.ts` `dataLifecycle`), so a hold can be
 *   scoped to posts or to pages as well as hold the whole tenant. Before that
 *   the hold-creation API (which only accepts registered keys) could protect
 *   them only with a tenant-wide hold. A test asserts the constants equal the
 *   registered keys.
 */
export const BLOG_INSTITUTIONS_LIFECYCLE_KEY = "blog_content.blog_institutions";
export const BLOG_POSTS_LIFECYCLE_KEY = "blog_content.blog_posts";
export const BLOG_PAGES_LIFECYCLE_KEY = "blog_content.blog_pages";
