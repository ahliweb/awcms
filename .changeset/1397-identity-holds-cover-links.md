---
"awcms": patch
---

Any active legal hold on identity data (the whole tenant, or an `identity_access.*` or `profile_identity.*` key) now keeps the external identity links of a removed SSO provider from the purge by age, as it does for account erasure (owner decision of 2 January 2027, `sql/1630`). A kept link keeps its provider, and the dry run counts both as held. Before, only a hold on `identity_access.auth_providers` or on the tenant kept them (Issue #1397).
