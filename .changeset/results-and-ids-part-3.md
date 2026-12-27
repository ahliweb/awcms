---
"awcms": patch
---

Small corrections (#2395):

- The business-scope routes answer 400 `VALIDATION_ERROR` for an id that is not a UUID.
- A WhatsApp dispatch pass renews only the lease it claimed, and a file source that fails for one tenant is still asked for the others.
- Migration `1140` ends webhook subscriptions that stayed with accounts revoked together with their connection before #2332, and deletes their signing secrets. It prints counts only and changes nothing when run again.
- `security:readiness` checks that none of the social roles or the channel reply role may create roles, create databases or replicate.
- Comments that named version 11.0.0 for a column drop that has not happened now point to Issue #1663.
- When `security:readiness` reports one of these roles, run `ALTER ROLE <role> NOCREATEROLE NOCREATEDB NOREPLICATION`.
