---
"awcms": patch
---

hardening(push_delivery, auth): a `web_push` subscription endpoint must be an `https:` URL on a known push service host (`fcm.googleapis.com`, `android.googleapis.com`, `push.services.mozilla.com`, `notify.windows.com`, `push.apple.com`, plus subdomains). Registration answers `422 VALIDATION_FAILED` for any other host, and the dispatcher refuses a stored endpoint outside the list without a DNS lookup or connection (non-retryable, not counted on the push circuit breaker). The new optional `PUSH_WEB_PUSH_ALLOWED_HOST_SUFFIXES` adds host suffixes to the list; set it on the app and on `push:dispatch`. The push module's outbound requests follow no redirect and connect to the address the SSRF guard validated: `ssrfSafeFetch` gains the opt-in `pinResolvedAddress` (and a `resolver` test seam), and the default push client enables it. `docs/awcms/push-notifications` (en/id) describes the list.
