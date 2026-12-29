---
"awcms": patch
---

Two integration test files set `APP_URL` for the whole process and did not put it back, so the unsharded run in the release workflow failed. They now set it for their own suite only.
