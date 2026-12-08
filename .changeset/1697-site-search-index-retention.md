---
"awcms": patch
---

docs(site_search): retention decision for `awcms_site_search_documents` (Issue #1697, epic #1397, owner decision of 6 Dec 2026, class "Turunan"): the search index is derived and rebuildable, FOLLOWS ITS SOURCE and has no clock of its own. The `site_search` module declares that as a reasoned refusal (`exemptions.boundedByDesign`, with the growth ceiling and the three delete paths, all keyed by the source), the table leaves the legacy ledger (99 to 98) and the PII inventory is renumbered. `tests/site-search-documents-retention.test.ts` fails when an age-keyed `DELETE` appears, another `DELETE` is added, or the public-only CHECK of `sql/064` is loosened. Open decisions recorded, not guessed: the PII verdict of the text columns stays `unknown`, and documents of a source key that is no longer registered are kept (no sweep reaches them). No schema, API, event or runtime behaviour change; nothing is purged.
