---
"awcms": patch
---

Tests only: the two-process coherence suites now capture a fixture worker's
stderr and fail fast, with its exit code and stderr tail, when the worker exits
before it answers `/who`. The readiness deadline is raised from 20-30 s to 60 s
(hook and test timeouts raised to match). No runtime behaviour changes.
