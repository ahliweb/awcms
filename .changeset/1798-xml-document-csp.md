---
"awcms": patch
---

fix(security-headers): XML responses (sitemap, feed) get an XML-document CSP so the browser's XML viewer renders (Issue #1798). The page policy blocked the viewer's inline style and script, so a sitemap opened in a tab showed raw text. A response with `Content-Type` `application/xml`, `text/xml` or `application/*+xml` (not `image/svg+xml`) now carries `XML_DOCUMENT_CSP` (`default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`); HTML and JSON keep the page policy, with no `'unsafe-inline'`. Every other security header is unchanged. No endpoint, migration or event changed.
