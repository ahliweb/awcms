---
"awcms": patch
---

hardening(security): per-source rate-limit keys use the IPv6 /64 prefix. A new `rateLimitKeyForIp` helper in `src/lib/security/rate-limit.ts` keys an IPv4 address on itself, an IPv4-mapped IPv6 address on the IPv4 it carries, and any other IPv6 address on its /64 prefix in one fixed spelling. The paired auth helper (`checkAuthRateLimit`), the auth routes that key their own bucket on the client address (profile, preferences, password change, sessions list, revoke, revoke-all and end-everywhere, session introspection, MFA enrolment, session hand-off, SSO callback) and `POST /api/v1/setup/initialize` build their bucket keys through it, so addresses inside one /64 share one bucket. Audit rows and address hashes still carry the full address. No change for IPv4 clients.
