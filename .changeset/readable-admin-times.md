---
"awcms": patch
---

Times in the admin read as dates (#2261). Thirty screens printed 66 times the way the database stores them, `2026-12-23T03:41:44.498Z`. They now read "23 Dec 2026, 03:41 UTC" in the reader's language, and the exact value stays in the markup. The dashboard shows the status of the tenant as a word in the reader's language instead of `active`.
