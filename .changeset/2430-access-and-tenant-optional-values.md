---
"awcms": minor
---

fix(auth, access, tenant): a wrong value in an optional field is refused with 400 and named, instead of ignored. **A client that sends such a value now gets 400.** The routes and fields are:

- `POST /api/v1/auth/login`, `/auth/register`, `/auth/password/forgot`, `/auth/password/reset`, `/auth/invitations/{token}/accept`, `/setup/initialize`, `/comments` and `/newsletter/subscribe`: `challengeId`, `challengeAnswer`, `challengeToken` and `turnstileToken`, with and without a challenge provider. Null counts as not sent. With a provider, such a value led to the "required" answer of that provider (`TURNSTILE_REQUIRED` for Turnstile), or was ignored when another field had a valid token. The code is `VALIDATION_ERROR` now.
- `POST /api/v1/auth/mfa/totp/verify` and `/auth/mfa/step-up`: `code` and `recoveryCode`, also when the other one is right.
- `POST /api/v1/access/evaluate`: `resourceType`, `resourceId` (a UUID) and `resourceAttributes` (an object).
- `POST /api/v1/identity/business-scope/exceptions/{id}/approve` and `/reject`: `decisionReason`. Null still means that there is no reason.
- `POST /api/v1/profiles/{id}/identifiers`: `isPrimary`.
- `PUT /api/v1/tenant/navigation/sidebar`: every row must be an object, and in it `typeKey`, `entryKey`, `labelOverride`, `position` (an integer) and `hidden`. Null is still taken for `labelOverride` and for the `typeKey` of an item.

A field that is missing keeps its default. Apart from the fields named above that take it, null is refused, as the contract says; it counted as missing before. The list of known fields in `scripts/lib/silent-default-ledger.ts` goes from 111 to 63 (Issue #2430).
