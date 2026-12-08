---
"awcms": patch
---

test(realtime): the oversize-frame progress-stream tests (telegram, push, inbox) insert their four rows in ONE transaction (Issue #1754), so the wake hint is delivered at a single COMMIT and no stream tick can split the set across frames. Before, four separate transactions let a tick land between inserts and the test saw only plain `progress` frames. No product behaviour change.
