---
"awcms": minor
---

`data-lifecycle:archive-purge` now deletes the external identity links of a removed SSO provider together with the provider, 180 days after its removal (owner decision of 2 January 2027, `sql/1620`). Before, a provider that a person had ever linked stayed forever. Links of live providers and of other tenants cannot be deleted. The link of a person whose processing is restricted, or who asked for it, stays and keeps the provider. A provider that a sign-in request still refers to stays with its links. A legal hold on `identity_access.auth_providers` or on the tenant keeps both. Any other active hold on identity data (an `identity_access.*` key, such as `identity_access.sessions`) keeps the links, and so their providers (`sql/1630`); the dry run counts them as held.

The dry run of `identity_access.auth_providers` counts links and providers, reports the links as `linkedCount`, and counts restricted rows as held. The audit event of each purge batch states the deleted links apart (`purgedLinkedCount`).

Operator action (`sql/1620`): pause the purge job, apply the migrations (`sql/1620`, `sql/1630`), run `data-lifecycle:archive-purge --dry-run`, then resume. The first run deletes the links of every provider removed more than 180 days ago, and they cannot be restored except from a backup (Issue #1397).

Before you resume the job:

- List the active legal holds of every tenant. With `sql/1630` applied, a hold on the whole tenant or on an `identity_access.*` key (such as `identity_access.sessions` or `identity_access.auth_providers`) keeps these links.
- If `identity-access:sso-jit-display-name:backfill` is still pending, run it first: it finds accounts through their links.
