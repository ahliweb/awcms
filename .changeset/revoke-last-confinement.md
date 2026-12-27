---
"awcms": minor
---

feat(identity-access): somebody who is confined to some business scopes does not end a person's last live confinement, their own or another's (ADR-0191 amendment 5), behind `IDENTITY_ACCESS_GRANTER_BOUND_MODE`. In the default `report` mode nobody is refused; the audit trail records `grant_bound_would_refuse` with `rule: last_confinement`. In `enforce` the revoke route answers 409 `LAST_SCOPE_ASSIGNMENT`, and somebody who is not confined, or a tenant-wide `owner`, revokes instead. The last one is the one that ends last: another confinement counts only when it ends no earlier, so a confined administrator cannot replace a permanent confinement with a dated one. Expiry is not affected. `bun run identity-access:granter-bounds:report` prints how many people could still end a last confinement: check that it is not 0 before `enforce`. If a deployment already runs `enforce`, the rule refuses from this release on; the upgrade advice of amendment 4 applies.
