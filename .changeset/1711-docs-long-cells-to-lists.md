---
"awcms": patch
---

docs: long table cells in the rest of the documentation become lists (Issue #1711, part 2, closes the issue). 58 files held a run of 500 to 3,199 padding characters because prettier pads a markdown table to its widest cell; every table with a cell over 300 characters in those files (and in the Indonesian mirrors of them) is now a list with the same content, preceded by a `Columns:` line that keeps the original headers. `bun run api:docs:generate` renders a table as a list when a cell exceeds 300 characters, so `docs/awcms/api-reference.md` stays free of padding runs when regenerated. `tests/adr-index-integrity.test.ts` now reads ADR index rows written as list items as well as table rows. No tracked Markdown file has a run of 500 or more spaces, dashes, equals signs, underscores or dots any more.
