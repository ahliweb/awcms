---
"awcms": patch
---

fix: a request that fails on the server answers 500, not 404 (#2283). Every API route and page that did not catch its own failure said that the requested resource does not exist. It now answers status 500, or 503 while the database refuses new work, without naming the reason. The failure is logged under the correlation id of the answer, and it counts once in the request metrics.
