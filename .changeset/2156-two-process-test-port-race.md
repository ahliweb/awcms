---
"awcms": patch
---

test(integration): the two-process authorization revocation test restarts its fixture on a freshly probed port range when a worker loses the probe-to-bind port race ("Is port N in use?"), at most five times. Any other startup failure is thrown unchanged. Test-only: no runtime, route, schema or gate change.
