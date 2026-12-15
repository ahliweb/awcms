/**
 * The lifecycle descriptor keys the manual purge endpoints ask the legal-hold
 * guard about (Issue #2107).
 *
 * - `BLOG_INSTITUTIONS_LIFECYCLE_KEY` is the REGISTERED descriptor of
 *   `awcms_blog_institutions` (`module.ts` `dataLifecycle`), so an operator can
 *   scope a hold to it as well as hold the whole tenant.
 * - `BLOG_POSTS_LIFECYCLE_KEY` and `BLOG_PAGES_LIFECYCLE_KEY` name tables that
 *   have NO `dataLifecycle` descriptor yet (they sit on the coverage gate's
 *   legacy ledger). The hold-creation API only accepts registered keys, so
 *   today only a TENANT-WIDE hold (`descriptorKey: null`) can protect a post or
 *   a page. These constants are what a scoped hold would match the day those
 *   descriptors are registered; using them now means the purge endpoints do not
 *   have to change then, and a tenant-wide hold already stops them.
 */
export const BLOG_INSTITUTIONS_LIFECYCLE_KEY = "blog_content.blog_institutions";
export const BLOG_POSTS_LIFECYCLE_KEY = "blog_content.blog_posts";
export const BLOG_PAGES_LIFECYCLE_KEY = "blog_content.blog_pages";
