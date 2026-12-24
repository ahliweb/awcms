---
"awcms": patch
---

ci: the data file check also reads merge commits, and files that differ between the disk and git

`bun run data-files:check` missed a data file in these cases:

- a merge commit added it,
- it was added to a folder with an exception and taken out again,
- its rows were removed on disk only, or the file was missing there,
- it took the place of a link.
