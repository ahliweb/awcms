---
"awcms": patch
---

perf(public): a public blog page view resolves its tenant and opens its tenant transaction in ONE transaction (Issue #1632). The five HTML view routes (`/blog/{tenantCode}`, post, category, tag, static page) used to run an autocommit `awcms_tenants` lookup on its own pool checkout, outside the work-class gate and circuit breaker, and then a second `withTenantOrThrow` transaction. The new `withTenantByCodeOrThrow` makes the lookup the first statement of the single gated transaction and binds `app.current_tenant_id` in that same statement; tenant isolation, ABAC/RLS context, cache headers, canonical/hreflang and the generic 404 for unknown or inactive tenants are unchanged. An unknown tenant code now briefly holds an `interactive` slot for one indexed lookup. The locale 307 for bare URLs is intentionally NOT removed (ADR-0098); see the capacity runbook. The before/after measurement with `loadtest:compare` is still to be run off the laptop.
