---
"awcms": patch
---

hardening(identity_access, newsletter): links placed in the account-lockout notice and in the newsletter confirmation email are built from the origin declared in `APP_URL` (new `resolveDeclaredOrigin`), or from a tenant origin read from `awcms_tenant_domains`: the granted cross-origin origin, or, for a same-origin newsletter subscription, the tenant's primary verified domain (oldest verified when none is primary), falling back to `APP_URL` when the tenant has none. They no longer read the `Host` or `X-Forwarded-Host` of the request that triggered the message, matching the password-reset and invitation links. `docs/awcms/deployment-profiles` (en/id) states the rule.
