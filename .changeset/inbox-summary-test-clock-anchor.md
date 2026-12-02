---
"awcms": patch
---

The omnichannel inbox daily-summary integration test anchors its injected clock
on the database date instead of a fixed calendar day, so it no longer fails
once that day has passed.
