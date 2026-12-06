---
"awcms": patch
---

feat(public): links that still name the bare public URL now point straight at the locale-prefixed one (Issue #1713, ADR-0098). Site-search results (ranked results and suggestions) link to `/{locale}/blog/{tenantCode}/{slug}` using the search locale, the `comments` thread/resource URL uses the request locale, and the URL social-publishing puts in an outgoing post uses the article's own locale (a scheduled publish has no request, so the article's locale keeps the link deterministic). One helper, `localizePublicLink` in `src/lib/i18n/public-locale-path.ts`, built on the existing `carryLocaleThroughRedirect`. Unsupported or absent locales and non-prefixed surfaces (`search`, feeds, sitemaps) keep the bare path. The 307 stays; canonical, hreflang, sitemap, feeds and cache headers are unchanged.
