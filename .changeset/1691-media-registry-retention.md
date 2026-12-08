---
"awcms": patch
---

docs(media_library): retention decision for `awcms_news_media_objects` (Issue #1691, epic #1397, owner decision of 6 Dec 2026, class "Media"): the registry row, copyright metadata included, FOLLOWS ITS OBJECT and has no clock of its own. The `media_library` module declares that as a reasoned refusal (`exemptions.boundedByDesign`, with the growth ceiling and the only two removal paths: the reconcile job's TTL purge of an upload that never completed, and the administrator's `media.purge`), the table leaves the legacy ledger (100 to 99) and the PII inventory is renumbered. `tests/media-objects-retention.test.ts` fails when another `DELETE` appears or one of the two gains an age-only predicate. Open decision recorded: soft-deleted rows nobody purges are kept without a limit. No schema, API, event or runtime behaviour change; nothing is purged.
