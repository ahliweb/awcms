---
"awcms": patch
---

fix(edge-cache): a purge that Varnish refuses is no longer recorded as sent (Issue #2225). `infra/varnish/default.vcl` called the `ban()` action, which cannot report that Varnish refused the expression, and then answered 200. The queue marked the row done while the old page stayed cached until its TTL. The handler now calls `std.ban()` and answers 500 with Varnish's reason, so the row is retried and parks in `failed`; the reason is also written to the Varnish log. The shipped expression is valid, so no purge fails today: this matters when someone changes the VCL. A running deployment keeps the old handler until its operator reloads the VCL or recreates the Varnish container.
