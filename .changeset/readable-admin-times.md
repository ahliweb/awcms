---
"awcms": patch
---

Times in the admin read as dates (#2261). Thirty-two screens showed them the way the database stores them, `2026-12-23T03:41:44.498Z`. They now read "23 Dec 2026, 03:41 UTC" in the reader's language. That includes the lists that refresh by themselves: Mission Control, the live orchestration screen and the push queue. The dashboard shows the status of the tenant as a word in the reader's language instead of `active`.
