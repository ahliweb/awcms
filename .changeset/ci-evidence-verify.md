---
"awcms": patch
---

`bun run ci:evidence:verify` reads the CI evidence of a commit back and says whether it still describes that commit. Without `--file` it exits 0 only when the newest CI run of the commit concluded with success and its record says that every job succeeded. With `--file` it judges a file without asking for the run (#2056).
