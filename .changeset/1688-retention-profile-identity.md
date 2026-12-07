---
"awcms": patch
---

chore(profile_identity): retention basis for the three profile tables (Issue #1688, epic #1397, owner decision of 6 Dec 2026, class "Identitas & akun": kept while the account is active, anonymised 90 days after a soft delete per ADR-0094). `awcms_profiles` and `awcms_profile_identifiers` get a reasoned `exemptions.boundedByDesign` entry on the `profile_identity` descriptor, `awcms_profile_entity_links` (no code writes it) a central `BOUNDED_BY_DESIGN` entry, and all three leave the legacy retention ledger (94 to 91). No behaviour, schema or data changes. The 90-day anonymisation after a soft delete is not automated yet (recorded as a follow-up); when built it must overwrite all five value columns of `awcms_profile_identifiers` (ADR-0182 release N).
