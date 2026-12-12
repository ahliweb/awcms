---
"awcms": patch
---

perf(blog-content): the tenant blog feed (`/blog/{tenantCode}/feed.xml`) resolves the media of all its items with one `resolveMediaReferences` call instead of one per post (Issue #1981). The new `resolveNewsArticlePreviewImages` unites the candidate ids of every post, resolves them once and picks each post's winner from the shared result, so a feed of 50 posts makes one media query instead of 50 inside a single transaction. Each item keeps exactly the image the single-post form chooses; the feed format is unchanged. `resolveNewsArticlePreviewImage` is now a thin wrapper over the bulk form.
