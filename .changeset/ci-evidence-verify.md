---
"awcms": patch
---

`bun run ci:evidence:verify` reads the CI evidence of a commit back and says whether it still describes that commit. Only a complete, successful run of exactly that commit exits 0 (#2056).
