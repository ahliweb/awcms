---
"awcms": patch
---

fix(security-readiness): the default tenant-scoped branch of `checkRuntimeRoleGrants` now also fails on EXCESS `TRUNCATE`, `TRIGGER`, `REFERENCES` and column-level INSERT/UPDATE/REFERENCES grants to `awcms_app` (Issue #1625), as the narrowed branch already did. `TRUNCATE` ignores row-level security, so such a grant would let one tenant context empty every tenant's rows while the full readiness run stayed green. No such grant exists in the repository today.
