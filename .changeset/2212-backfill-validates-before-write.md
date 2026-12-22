---
"awcms": patch
---

fix(blog-content): the Portable Text backfill no longer stores a body the write path would refuse

`bun run blog:portable-text:backfill` now validates each converted body before writing it. A row that fails is left unchanged, keeps rendering from its legacy blocks, and is counted as `skippedInvalid`; the run then exits non-zero and logs the row ids. A malformed row no longer aborts its whole tenant, a body without any known block type no longer loses its search text, and skipped rows no longer use up the batch. (#2212)
