---
"awcms": patch
---

The "No hardcoded secret" readiness check now reads the files directly under `src/` and `scripts/`, which its pathspecs left out. It also reads a quoted key (including in `package.json`), a `string`-annotated declaration and a literal wrapped to the next line. Lines that were labels, messages or fixtures are excluded narrowly; the remaining limits are listed in the source comment.
