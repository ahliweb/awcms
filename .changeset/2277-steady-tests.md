---
"awcms": patch
---

test: the WebAuthn cost test measures the CPU time of its own process, and the inventory threshold browser test waits for the page's own reload. Both failed at random on a busy machine. No product code changes (#2277, #2265).
