---
"awcms": patch
---

docs(identity_access): retention decision for `awcms_tenant_auth_policies` (Issue #1687, epic #1397, owner decision of 7 Dec 2026): bounded by design, one row per tenant, no age-based purge. The `identity_access` module declares it as a reasoned refusal (`exemptions.boundedByDesign`, with the growth ceiling and the handling of the one personal column `break_glass_identity_ids`, which the ADR-0094 erasure removes from the list), the table leaves the legacy ledger (84 to 83) and the PII inventory is renumbered. `tests/tenant-auth-policies-retention.test.ts` fails when a `DELETE` of the table appears in `src/`. No schema, API, event or runtime behaviour change; nothing is purged.
