---
"awcms": minor
---

security(access): the impact report of ADR-0191 step 4 (Issue #2162): `bun run identity-access:granter-bounds:report -- --tenant <uuid> [--days 30] [--json]`, read-only and per tenant. It lists the assigners with `grant_bound_would_refuse` audit rows in the window, the still-pending invitations and unredeemed delegated grants whose roles exceed their creator's current tenant-wide holdings (not re-checked at redemption, ADR-0191 amendment 1 decision B), and a VERDICT line for switching `IDENTITY_ACCESS_GRANTER_BOUND_MODE` to `enforce`. Counts and masked ids only. Operators: run it, revoke and reissue what it lists, rerun until the verdict is safe, then switch; keep the switch for one further release as the rollback. The set arithmetic is the write path's own (`countKeysOverGranterBound`, extracted from `assertRolesWithinGranterBounds`); no behavior change to the check.
