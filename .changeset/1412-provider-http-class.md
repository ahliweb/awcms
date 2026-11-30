---
"awcms": patch
---

feat(observability): add `provider_call_http_class_total{provider,statusClass}`, a closed four-value (`429`, `5xx`, `4xx`, `other`) provider HTTP status class counter, emitted by telegram delivery and the Cloudflare DNS adapter (Issue #1412 remainder). `provider_call_total`, the circuit breaker and every decision path are unchanged; 2xx/3xx emit nothing; the label never carries a raw status, tenant id or body. Runbook and metrics catalogue (EN/ID) updated; other call sites are documented as not wired.
