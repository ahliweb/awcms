---
"awcms": patch
---

fix(blog_content): register `dataLifecycle` descriptors for blog posts and pages (Issue #2127). `blog_content.blog_posts` and `blog_content.blog_pages` are now registered `delegated` descriptors (`status_transition_then_purge`, legal hold `overrides_retention`, no scheduled sweep), so a legal hold scoped to them is accepted and the manual purge endpoints refuse a held post or page with `409 LEGAL_HOLD_ACTIVE`; before, only a tenant-wide hold protected them. The two tables leave the coverage gate's legacy ledger (77 to 75) and the PII inventory is renumbered. The pending-upload TTL purge (`purgeExpiredPendingNewsMediaObject`) is documented as outside hold scope. Docs in `docs/awcms/data-lifecycle*.md` and the blog-content and data-lifecycle READMEs (en/id).
