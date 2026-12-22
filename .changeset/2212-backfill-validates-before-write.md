---
"awcms": patch
---

fix(blog-content): the Portable Text backfill no longer stores a body the write path would refuse

`bun run blog:portable-text:backfill` now validates each converted body before writing it. A row that fails is left unchanged, keeps rendering from its legacy blocks, is counted as `skippedInvalid` and gets one warning with its id; the run then exits non-zero. A malformed row no longer ends the run, a body without any known block type no longer loses its search text, skipped rows no longer use up the batch, and a dry run now counts every row instead of the first 500. (#2212)
