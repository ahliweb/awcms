---
"awcms": patch
---

docs(data_lifecycle): retention decision for `awcms_data_lifecycle_legal_holds` (Issue #1696, epic #1397, owner decision of 6 Dec 2026, class "Bukti tata kelola"): governance evidence retained with no age-based purge. The `data_lifecycle` module declares it as a reasoned refusal (`exemptions.boundedByDesign`: human-authored, released rather than deleted, no time ceiling by decision), the table leaves the legacy ledger (83 to 82) and the PII inventory is renumbered. The PII status of the free-text columns stays `unknown` and held. `tests/legal-holds-retention.test.ts` fails when a `DELETE` of the table appears in `src/`. No schema, API, event or runtime behaviour change; nothing is purged.
