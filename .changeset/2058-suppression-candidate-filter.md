---
"awcms": patch
---

perf(email): the suppression check at enqueue asks the database only about the addresses being sent to (Issue #2058). `fetchSuppressedRecipientHashes` answered through `fetchSuppressionIndex`, which reads every suppression row of the tenant, so deciding whether to send one invitation or security notice cost O(suppressions) — and bounces and unsubscribes accumulate without pruning. The candidate hash forms are now a required argument and are filtered in SQL with the `recipient_hash = ANY(string_to_array(...))` shape already used elsewhere in the same file; an empty candidate list issues no statement at all.

All three enqueue callers pass their hashes: `direct-address-notification.ts` and `email-test-send.ts` check a single address, and `announcement-directory.ts` now computes each row's forms once and reuses them for both the query and the match instead of rebuilding them inside the filter. The dispatcher's whole-list read in `email-dispatch.ts` is deliberately untouched: one pass per dispatch amortizes it over every claimed row.

No behaviour change. The purpose rules (`suppressionBlocksPurpose`, Issue #1161, ADR-0151 section 4) and the matching of every ring key plus the pre-#1663 unkeyed form (ADR-0179 section 4.3) are preserved exactly — only the set of rows fetched is narrowed. `tests/email-suppression-candidate-filter.test.ts` pins the statement's candidate list, the no-candidates short circuit, and both purpose rules; it fails if the filter is removed from the query.
