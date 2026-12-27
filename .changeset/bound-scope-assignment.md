---
"awcms": minor
---

feat(identity-access): a business-scope assignment is bounded by what the granter holds (ADR-0191 amendment 4). Two rules, both behind `IDENTITY_ACCESS_GRANTER_BOUND_MODE`: the role may not confer more than the granter holds tenant-wide or at that scope, and a granter confined to some scopes may only give away a scope they hold or one under it. In the default `report` mode nobody is refused; the audit trail records `grant_bound_would_refuse`. In `enforce` the route answers 409 `ROLE_NOT_WITHIN_HOLDINGS` or 409 `SCOPE_NOT_WITHIN_HOLDINGS`. If a deployment already runs `enforce`, the new rules refuse from this release on: set `report` for the upgrade, read `bun run identity-access:granter-bounds:report -- --tenant <uuid>` after a while, then return to `enforce`. The report also lists active assignments over their granter's holdings, for information.
