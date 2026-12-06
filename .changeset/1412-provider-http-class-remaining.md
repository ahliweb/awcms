---
"awcms": patch
---

ops(integration): `provider_call_http_class_total{provider,statusClass}` (Issue #1412) is now also emitted by the object-storage sync uploader, SSO/OIDC (discovery, JWKS, token exchange) and Turnstile siteverify, in addition to telegram delivery and the Cloudflare DNS adapter. Closed four-value class (`429`/`5xx`/`4xx`/`other`), 2xx/3xx and network errors emit nothing, labels never carry a tenant id, URL or raw status. Observability only: breaker decisions, timeouts, fail-closed behaviour and client-facing results are unchanged. Social publishing and telegram engagement remain unwired (rest of #1412). Docs (en/id) list the wired sites.
