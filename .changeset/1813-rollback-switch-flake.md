---
"awcms": patch
---

test(crm_follow_up): the beyond-cap revision-history test builds its own office, viewer and pipelines, so it can no longer push the shared viewer past the 25-pipeline cap of a confined list and make the rollback-switch test flaky (Refs #1813). Test-only; no product code changes.
