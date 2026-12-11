---
"awcms": patch
---

hardening(identity_access, newsletter): links placed in the account-lockout notice and in the newsletter confirmation email are built from the origin declared in `APP_URL` (new `resolveDeclaredOrigin`), or, for a granted cross-origin newsletter request, from the tenant origin verified through `awcms_tenant_domains`. They no longer read the `Host` or `X-Forwarded-Host` of the request that triggered the message, matching the password-reset and invitation links. `docs/awcms/deployment-profiles` (en/id) states the rule.
